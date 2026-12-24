import http, {type IncomingMessage} from "node:http";
import type {AddressInfo} from "node:net";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import WebSocket, {WebSocketServer} from "ws";
import {routes} from "@lodestar/api";
import {createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {gloas, ssz} from "@lodestar/types";
import {toPubkeyHex, toRootHex} from "@lodestar/utils";
import type {IBlsVerifier} from "../../../../src/chain/bls/index.js";
import {BuilderApiClient} from "../../../../src/execution/builder/apiClient.js";
import {IClock} from "../../../../src/util/clock.js";
import {createMetricsTest} from "../../metrics/utils.js";

const {getExecutionPayloadBid, submitBuilderPreferences} = vi.hoisted(() => ({
  getExecutionPayloadBid: vi.fn(),
  submitBuilderPreferences: vi.fn(),
}));

vi.mock("@lodestar/api/builder", () => ({
  getClient: () => ({getExecutionPayloadBid, submitBuilderPreferences}),
}));

const fuluForkEpochs = {
  ALTAIR_FORK_EPOCH: 0,
  BELLATRIX_FORK_EPOCH: 0,
  CAPELLA_FORK_EPOCH: 0,
  DENEB_FORK_EPOCH: 0,
  ELECTRA_FORK_EPOCH: 0,
  FULU_FORK_EPOCH: 0,
};

describe("execution/builder/bidStreams", () => {
  const slot = 10;
  const bidDeadline = 400;
  const defaultCutoffMs = 2000;
  const httpBidValue = 1;
  const parentHash = Buffer.alloc(32, 0xaa);
  const parentRoot = Buffer.alloc(32, 0xbb);
  const proposerPubkey = Buffer.alloc(48, 0xcc);
  const context = {slot, parentHash, parentRoot, proposerPubkey};

  const auth = ssz.gloas.SignedBuilderRequestAuth.defaultValue();
  auth.message.slot = slot;
  auth.message.data = Buffer.from("builder.example.com");

  const cleanup: (() => void)[] = [];

  // Time only passes if a test advances it, connections are real and take however long they need
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({toFake: ["Date", "setTimeout", "clearTimeout"]});
  });

  afterEach(() => {
    for (const fn of cleanup.splice(0)) fn();
    vi.useRealTimers();
  });

  /** Unlike `vi.waitFor` this does not advance the time */
  async function waitFor(isDone: () => boolean): Promise<void> {
    while (!isDone()) await new Promise((resolve) => setImmediate(resolve));
  }

  function getBid(value: number, overrides?: Partial<gloas.ExecutionPayloadBid>): gloas.SignedExecutionPayloadBid {
    const signedBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
    Object.assign(signedBid.message, {
      slot,
      parentBlockHash: parentHash,
      parentBlockRoot: parentRoot,
      blockHash: Buffer.alloc(32, 0xdd),
      value,
      ...overrides,
    });
    return signedBid;
  }

  function getBidMessage(signedBid: gloas.SignedExecutionPayloadBid, type = 0x01, fork = 0x07): Buffer {
    return Buffer.concat([Buffer.from([type, fork]), ssz.gloas.SignedExecutionPayloadBid.serialize(signedBid)]);
  }

  /** Start a builder, `statusCode` returned by `onRequest` rejects the stream */
  async function startBuilder(
    onStream: (ws: WebSocket) => void,
    onRequest: (req: IncomingMessage) => number | undefined = () => undefined
  ): Promise<string> {
    const wss = new WebSocketServer({noServer: true});
    const server = http.createServer();
    server.on("upgrade", (req, socket, head) => {
      const statusCode = onRequest(req);
      if (statusCode === undefined) {
        wss.handleUpgrade(req, socket, head, onStream);
      } else {
        socket.end(`HTTP/1.1 ${statusCode} ${http.STATUS_CODES[statusCode]}\r\nContent-Length: 0\r\n\r\n`);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => {
      for (const ws of wss.clients) ws.terminate();
      server.close();
    });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async function getClient(url: string, {slotStartMs = Date.now(), gloasForkEpoch = 0, hezeForkEpoch = Infinity} = {}) {
    const clock = {currentSlot: slot, msFromSlot: () => Date.now() - slotStartMs} as unknown as IClock;
    const config = createChainForkConfig({
      ...defaultChainConfig,
      ...fuluForkEpochs,
      GLOAS_FORK_EPOCH: gloasForkEpoch,
      HEZE_FORK_EPOCH: hezeForkEpoch,
    });
    const bls = {verifySignatureSets: vi.fn().mockResolvedValue(true)};
    const metrics = createMetricsTest();
    const handshakes = vi.spyOn(metrics.builderApi.bidStreamHandshakes, "inc");
    const messages = vi.spyOn(metrics.builderApi.bidStreamMessages, "inc");
    const activeInc = vi.spyOn(metrics.builderApi.bidStreamsActive, "inc");
    const activeDec = vi.spyOn(metrics.builderApi.bidStreamsActive, "dec");
    const fallbacks = vi.spyOn(metrics.builderApi.bidStreamFallbacks, "inc");
    const bidRequests = vi.spyOn(metrics.builderApi.bidRequests, "inc");
    const client = new BuilderApiClient(
      {bidDeadline, bidStreaming: true, userAgent: "Lodestar/test"},
      config,
      clock,
      bls as unknown as IBlsVerifier,
      metrics
    );
    cleanup.push(() => {
      client.close();
      expect(activeDec).toHaveBeenCalledTimes(activeInc.mock.calls.length);
    });

    getExecutionPayloadBid.mockResolvedValue({value: () => getBid(httpBidValue)});
    submitBuilderPreferences.mockResolvedValue({assertOk: vi.fn()});
    await client.submitBuilderPreferences(url, proposerPubkey, {preferences: {maxExecutionPayment: 0n}, auth});

    const entry: routes.validator.BuilderEntry = {
      url: Buffer.from(url),
      auth,
      builderPubkeys: [],
      maxExecutionPayment: 0n,
      minBid: 0n,
      builderBoostFactor: 100n,
    };
    const getBidValues = async (overrides?: Partial<typeof context>, cutoffMs = defaultCutoffMs): Promise<number[]> => {
      const ctx = {...context, ...overrides};
      const bids = await client.getExecutionPayloadBids(
        [entry],
        ctx.slot,
        ctx.parentHash,
        ctx.parentRoot,
        ctx.proposerPubkey,
        cutoffMs
      );
      return bids.map(({signedBid}) => signedBid.message.value);
    };
    /** Open streams and wait until builders responded `count` times */
    const openStreams = async (ctx = context, count = 1): Promise<void> => {
      const total = handshakes.mock.calls.length + count;
      client.openBidStreams(ctx);
      await vi.advanceTimersByTimeAsync(0);
      await waitFor(() => handshakes.mock.calls.length === total);
    };
    const waitForMessages = (count: number): Promise<void> => waitFor(() => messages.mock.calls.length === count);
    const waitForStreamsEnded = (count: number): Promise<void> => waitFor(() => activeDec.mock.calls.length === count);
    return {
      client,
      getBidValues,
      openStreams,
      waitForMessages,
      waitForStreamsEnded,
      handshakes,
      messages,
      fallbacks,
      bidRequests,
    };
  }

  it("requests the stream as specified and returns the latest bid once the auction ends", async () => {
    const onRequest = vi.fn();
    const onStream = vi.fn((ws: WebSocket) => ws.send(getBidMessage(getBid(500))));
    const url = await startBuilder(onStream, onRequest);
    const slotStartMs = Date.now() + 2000;
    const {client, getBidValues, openStreams, waitForMessages} = await getClient(`${url}/prefix/?key=1`, {slotStartMs});

    client.openBidStreams(context);
    await vi.advanceTimersByTimeAsync(999);
    expect(onRequest).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    // Preparing the same parent again keeps the stream open
    await openStreams();
    await waitForMessages(1);

    await vi.advanceTimersByTimeAsync(1000);
    const onBids = vi.fn();
    const bids = getBidValues().then(onBids);
    onStream.mock.calls[0][0].send(getBidMessage(getBid(300)));
    await waitForMessages(2);
    await vi.advanceTimersByTimeAsync(bidDeadline - 1);
    expect(onBids).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await bids;
    expect(onBids).toHaveBeenCalledExactlyOnceWith([300]);
    expect(getExecutionPayloadBid).not.toHaveBeenCalled();
    expect(onRequest).toHaveBeenCalledOnce();

    const req: IncomingMessage = onRequest.mock.calls[0][0];
    expect(req.url).toBe(
      `/prefix/eth/v1/builder/execution_payload_bid_stream/${slot}/${toRootHex(parentHash)}/${toRootHex(parentRoot)}/${toPubkeyHex(proposerPubkey)}?key=1`
    );
    expect(req.headers).toMatchObject({
      "eth-consensus-version": "gloas",
      "x-request-auth": Buffer.from(ssz.gloas.SignedBuilderRequestAuth.serialize(auth)).toString("base64"),
      "user-agent": "Lodestar/test",
      "date-milliseconds": String(slotStartMs - 1000),
      "x-timeout-ms": String(1000 + bidDeadline),
    });
  });

  it("keeps the latest valid bid if invalid messages are received", async () => {
    const url = await startBuilder((ws) => {
      ws.send(getBidMessage(getBid(100)));
      ws.send("text");
      ws.send(Buffer.alloc(0));
      ws.send(getBidMessage(getBid(200), 0x02));
      ws.send(getBidMessage(getBid(200), 0x01, 0x06));
      ws.send(Buffer.from([0x01, 0x07, 0xff]));
      ws.send(getBidMessage(getBid(200, {slot: slot + 1})));
      ws.send(getBidMessage(getBid(200, {parentBlockHash: Buffer.alloc(32, 1)})));
      ws.send(getBidMessage(getBid(200, {parentBlockRoot: Buffer.alloc(32, 1)})));
      ws.close();
    });
    const {getBidValues, openStreams} = await getClient(url);

    await openStreams();
    expect(await getBidValues()).toEqual([100]);
  });

  // The time is not advanced, block production does not have to wait for the end of the auction
  const maxMessages = 1024;
  it.each<{id: string; onStream: (ws: WebSocket) => void; bids: number[]}>([
    {
      id: "connection drops after a bid",
      onStream: (ws) => ws.send(getBidMessage(getBid(100)), () => ws.terminate()),
      bids: [100],
    },
    {
      id: "message is too large",
      onStream: (ws) => {
        ws.send(getBidMessage(getBid(100)));
        ws.send(Buffer.alloc(64 * 1024 + 1));
        ws.send(getBidMessage(getBid(200)));
      },
      bids: [100],
    },
    {
      id: "message has too many fragments",
      onStream: (ws) => {
        ws.send(getBidMessage(getBid(100)));
        for (let i = 0; i < 100; i++) ws.send(Buffer.alloc(0), {fin: false});
      },
      bids: [100],
    },
    {
      id: "too many messages are received",
      onStream: (ws) => {
        for (let i = 1; i <= maxMessages + 1; i++) ws.send(getBidMessage(getBid(i)));
      },
      bids: [maxMessages],
    },
  ])("stream ends if $id", async ({onStream, bids}) => {
    const onClose = vi.fn();
    const url = await startBuilder((ws) => {
      ws.on("close", onClose);
      onStream(ws);
    });
    const {getBidValues, openStreams} = await getClient(url);

    await openStreams();
    expect(await getBidValues()).toEqual(bids);
    expect(getExecutionPayloadBid).not.toHaveBeenCalled();
    await waitFor(() => onClose.mock.calls.length === 1);
  });

  const endings: {id: string; end: (ws: WebSocket) => void}[] = [
    {id: "builder closes", end: (ws) => ws.close()},
    {id: "builder goes away", end: (ws) => ws.close(1001)},
    {id: "connection drops", end: (ws) => ws.terminate()},
  ];

  it.each(endings)("requests the bid over HTTP if $id without a bid before block production", async ({end}) => {
    const {getBidValues, openStreams, waitForStreamsEnded, fallbacks} = await getClient(await startBuilder(end));

    await openStreams();
    await waitForStreamsEnded(1);
    expect(await getBidValues()).toEqual([httpBidValue]);
    expect(fallbacks).toHaveBeenCalledExactlyOnceWith({reason: "ended_early"});
    // The builder gets the full bid deadline
    expect(getExecutionPayloadBid.mock.calls[0][0].timeoutMs).toBe(bidDeadline);
  });

  it.each(endings)("does not request the bid over HTTP if $id without a bid during block production", async ({end}) => {
    const onStream = vi.fn((_ws: WebSocket) => {});
    const {getBidValues, openStreams, fallbacks} = await getClient(await startBuilder(onStream));

    await openStreams();
    const bids = getBidValues();
    end(onStream.mock.calls[0][0]);
    expect(await bids).toEqual([]);
    expect(getExecutionPayloadBid).not.toHaveBeenCalled();
    expect(fallbacks).not.toHaveBeenCalled();
  });

  it("does not request the bid over HTTP if the auction ended without a bid before block production", async () => {
    const {getBidValues, openStreams, waitForStreamsEnded} = await getClient(await startBuilder(vi.fn()));

    await openStreams();
    await vi.advanceTimersByTimeAsync(bidDeadline);
    await waitForStreamsEnded(1);
    expect(await getBidValues()).toEqual([]);
    expect(getExecutionPayloadBid).not.toHaveBeenCalled();
  });

  it.each([204, 302, 400, 401, 404])("requests the bid over HTTP if the stream is rejected with %i", async (code) => {
    const url = await startBuilder(vi.fn(), () => code);
    const {getBidValues, openStreams, fallbacks} = await getClient(url);

    await openStreams();
    await vi.advanceTimersByTimeAsync(0);
    // The stream is not retried
    expect(vi.getTimerCount()).toBe(0);
    expect(await getBidValues()).toEqual([httpBidValue]);
    expect(fallbacks).toHaveBeenCalledExactlyOnceWith({reason: "not_connected"});
  });

  it("retries if the builder is unavailable", async () => {
    const onRequest = vi.fn().mockReturnValueOnce(503);
    const url = await startBuilder((ws) => ws.send(getBidMessage(getBid(100)), () => ws.close()), onRequest);
    const {getBidValues, openStreams, handshakes} = await getClient(url);

    await openStreams();
    await vi.advanceTimersByTimeAsync(100);
    await waitFor(() => handshakes.mock.calls.length === 2);
    expect(handshakes.mock.calls).toEqual([[{outcome: "unavailable"}], [{outcome: "accepted"}]]);
    expect(await getBidValues()).toEqual([100]);
  });

  it("does not retry if the auction is about to end", async () => {
    const url = await startBuilder(vi.fn(), () => 503);
    const {openStreams} = await getClient(url, {slotStartMs: Date.now() - 100});

    await openStreams();
    await vi.advanceTimersByTimeAsync(100);
    expect(vi.getTimerCount()).toBe(0);
  });

  /** Start a builder that does not upgrade the connection and keeps it open */
  async function startHttpServer(response?: string) {
    const onUpgrade = vi.fn();
    const onClose = vi.fn();
    const server = http.createServer().on("upgrade", (_req, socket) => {
      onUpgrade();
      // Sockets of the http server stay half-open, only `end` is emitted
      socket.on("end", onClose).resume();
      if (response) socket.write(response);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => server.close());
    return {url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, onUpgrade, onClose};
  }

  it("does not wait for a stream that is not connected", async () => {
    const {url, onUpgrade, onClose} = await startHttpServer();
    const {client, getBidValues, fallbacks} = await getClient(url);

    client.openBidStreams(context);
    await vi.advanceTimersByTimeAsync(0);
    await waitFor(() => onUpgrade.mock.calls.length === 1);

    expect(await getBidValues()).toEqual([httpBidValue]);
    expect(fallbacks).toHaveBeenCalledExactlyOnceWith({reason: "not_connected"});
    // The builder gets the full bid deadline
    expect(getExecutionPayloadBid.mock.calls[0][0].timeoutMs).toBe(bidDeadline);
    await waitFor(() => onClose.mock.calls.length === 1);
  });

  it("closes the connection if the stream is rejected", async () => {
    const {url, onClose} = await startHttpServer("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
    const {openStreams} = await getClient(url);

    await openStreams();
    // A reset of the connection would be an uncaught error otherwise
    await waitFor(() => onClose.mock.calls.length === 1);
  });

  it("replaces the stream if the parent changes", async () => {
    const newParentHash = Buffer.alloc(32, 0xee);
    const onClose = vi.fn();
    const onStream = vi.fn((ws: WebSocket) => ws.on("close", onClose));
    const {getBidValues, openStreams} = await getClient(await startBuilder(onStream));

    await openStreams();
    await openStreams({...context, parentHash: newParentHash});
    await waitFor(() => onClose.mock.calls.length === 1);

    const ws = onStream.mock.calls[1][0];
    ws.send(getBidMessage(getBid(100, {parentBlockHash: newParentHash})), () => ws.close());
    expect(await getBidValues({parentHash: newParentHash})).toEqual([100]);
  });

  it("requests the bid over HTTP if the block is produced on a different parent", async () => {
    const url = await startBuilder((ws) => ws.send(getBidMessage(getBid(100))));
    const {client, getBidValues, openStreams, waitForMessages, fallbacks} = await getClient(url);

    await openStreams();
    await waitForMessages(1);
    const otherParent = {...context, parentHash: Buffer.alloc(32, 0xee)};
    expect(await getBidValues(otherParent)).toEqual([httpBidValue]);
    expect(fallbacks).toHaveBeenCalledExactlyOnceWith({reason: "context_mismatch"});

    // Block production started, preparing the slot again must not open another stream
    const timerCount = vi.getTimerCount();
    client.openBidStreams(otherParent);
    expect(vi.getTimerCount()).toBe(timerCount);
  });

  it("closes the stream at the end of the auction if no block is produced", async () => {
    const onClose = vi.fn();
    const {openStreams} = await getClient(await startBuilder((ws) => ws.on("close", onClose)));

    await openStreams();
    await vi.advanceTimersByTimeAsync(bidDeadline);
    await waitFor(() => onClose.mock.calls.length === 1);
    // The builder is told about it, 1005 is a close without a status code
    expect(onClose.mock.calls[0][0]).toBe(1005);
  });

  it("does not wait for the builder to confirm the close", async () => {
    const {openStreams} = await getClient(await startBuilder((ws) => ws.pause()));

    await openStreams();
    await vi.advanceTimersByTimeAsync(bidDeadline);
    // ws has a timer until the connection is closed
    await waitFor(() => vi.getTimerCount() === 0);
  });

  it("uses a bid that arrived in time if the event loop lags", async () => {
    const onStream = vi.fn((_ws: WebSocket) => {});
    const {getBidValues, openStreams} = await getClient(await startBuilder(onStream));

    await openStreams();
    const bids = getBidValues();
    await new Promise((resolve) => setImmediate(resolve));
    // Nothing is read from the connection until the auction ended
    onStream.mock.calls[0][0].send(getBidMessage(getBid(100)));
    vi.advanceTimersByTime(bidDeadline);
    expect(await bids).toEqual([100]);
  });

  it("does not open streams for other proposers, slots or before Gloas", async () => {
    const url = await startBuilder(vi.fn());
    const {client} = await getClient(url);
    client.openBidStreams({...context, proposerPubkey: Buffer.alloc(48, 1)});
    client.openBidStreams({...context, slot: slot + 1});
    const {client: fuluClient} = await getClient(url, {gloasForkEpoch: 100});
    fuluClient.openBidStreams(context);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("streams bids of the fork at the slot", async () => {
    const hezeForkByte = 0x08;
    const onRequest = vi.fn();
    const url = await startBuilder((ws) => {
      ws.send(getBidMessage(getBid(100), 0x01, hezeForkByte));
      ws.send(getBidMessage(getBid(200)), () => ws.close());
    }, onRequest);
    const {getBidValues, openStreams, waitForStreamsEnded, messages} = await getClient(url, {hezeForkEpoch: 0});

    await openStreams();
    await waitForStreamsEnded(1);
    expect(await getBidValues()).toEqual([100]);
    expect(messages.mock.calls).toEqual([[{outcome: "valid"}], [{outcome: "wrong_fork"}]]);
    expect(onRequest.mock.calls[0][0].headers).toMatchObject({"eth-consensus-version": "heze"});
  });

  it("does not dial if cancelled right as the connect timer fires", async () => {
    const onRequest = vi.fn();
    const url = await startBuilder(vi.fn(), onRequest);
    const {client} = await getClient(url, {slotStartMs: Date.now() + 2000});

    client.openBidStreams(context);
    vi.advanceTimersByTime(1000);
    client.close();
    await new Promise((resolve) => setImmediate(resolve));

    expect(onRequest).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns an already-streamed bid past the bid cutoff", async () => {
    const url = await startBuilder((ws) => ws.send(getBidMessage(getBid(100)), () => ws.close()));
    const {getBidValues, openStreams, waitForStreamsEnded} = await getClient(url);

    await openStreams();
    await waitForStreamsEnded(1);
    await vi.advanceTimersByTimeAsync(defaultCutoffMs + 100);

    expect(await getBidValues()).toEqual([100]);
    expect(getExecutionPayloadBid).not.toHaveBeenCalled();
  });

  it("skips HTTP fallback past the bid cutoff without recording fallback or request metrics", async () => {
    const url = await startBuilder(vi.fn(), () => 404);
    const {getBidValues, openStreams, fallbacks, bidRequests} = await getClient(url);

    await openStreams();
    await vi.advanceTimersByTimeAsync(defaultCutoffMs);

    expect(await getBidValues()).toEqual([]);
    expect(getExecutionPayloadBid).not.toHaveBeenCalled();
    expect(fallbacks).not.toHaveBeenCalled();
    expect(bidRequests).not.toHaveBeenCalled();
  });

  it("caps the HTTP fallback timeout at the time left until the bid cutoff", async () => {
    const url = await startBuilder(vi.fn(), () => 404);
    const {getBidValues, openStreams, fallbacks, bidRequests} = await getClient(url);

    await openStreams();
    await vi.advanceTimersByTimeAsync(defaultCutoffMs - 150);

    expect(await getBidValues()).toEqual([httpBidValue]);
    expect(fallbacks).toHaveBeenCalledExactlyOnceWith({reason: "not_connected"});
    expect(bidRequests).toHaveBeenCalledOnce();
    expect(getExecutionPayloadBid).toHaveBeenCalledWith(expect.objectContaining({timeoutMs: 150}), {timeoutMs: 400});
  });

  it("ends an open stream at the bid cutoff and returns the latest bid", async () => {
    const url = await startBuilder((ws) => ws.send(getBidMessage(getBid(100))));
    const {getBidValues, openStreams, waitForMessages} = await getClient(url);

    await openStreams();
    await waitForMessages(1);
    const bids = getBidValues(undefined, 150);
    await vi.advanceTimersByTimeAsync(150);

    expect(await bids).toEqual([100]);
    expect(getExecutionPayloadBid).not.toHaveBeenCalled();
  });
});
