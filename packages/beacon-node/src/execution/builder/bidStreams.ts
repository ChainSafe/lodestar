import WebSocket from "ws";
import {ChainForkConfig} from "@lodestar/config";
import {Logger} from "@lodestar/logger";
import {ForkName, MAX_BUILDER_ENTRIES} from "@lodestar/params";
import {computeEpochAtSlot} from "@lodestar/state-transition";
import {BLSPubkey, Root, Slot, gloas, ssz} from "@lodestar/types";
import {byteArrayEquals, isErrorAborted, sleep, toHex, toPrintableUrl, toPubkeyHex, toRootHex} from "@lodestar/utils";
import {Metrics} from "../../metrics/metrics.js";
import {IClock} from "../../util/clock.js";

// Bids are sent as binary messages `[message type][fork][SSZ SignedExecutionPayloadBid]`, same format as
// implemented by Commit-Boost (Commit-Boost/commit-boost-client#509) and Lighthouse (sigp/lighthouse#10418)
const BID_MESSAGE_TYPE = 0x01;
const GLOAS_FORK_BYTE = 0x07;

/** Time before the slot start at which streams connect, keeps the handshake out of block production */
const STREAM_LEAD_MS = 1000;
/** Minimum time left until the auction ends to still attempt a connection */
const MIN_STREAM_WINDOW_MS = 250;
/** Delay before the first connection retry, doubles with each retry */
const RETRY_BACKOFF_MS = 100;
/** A bid is at most a few KB */
const MAX_MESSAGE_SIZE = 64 * 1024;
/** Empty fragments do not count towards the message size, but each of them has to be processed */
const MAX_FRAGMENTS_PER_MESSAGE = 16;
/** Maximum messages accepted on a stream, including pings and pongs */
const MAX_MESSAGES_PER_STREAM = 1024;

export type BidStreamHandshakeOutcome =
  | "accepted"
  | "no_stream"
  | "bad_request"
  | "refused"
  | "unsupported"
  | "unavailable"
  | "connect_error";

type InvalidMessageReason =
  | "text"
  | "unknown_type"
  | "wrong_fork"
  | "decode_failed"
  | "context_mismatch"
  | "invalid_bid";

export type BidStreamMessageOutcome = "valid" | InvalidMessageReason;

/** Reasons to request the bid over HTTP instead */
export type BidStreamFallbackReason = "no_stream" | "context_mismatch" | "not_connected" | "stream_error";

export type BidStreamContext = {
  slot: Slot;
  parentHash: Root;
  parentRoot: Root;
  proposerPubkey: BLSPubkey;
};

export type StreamedBid = {
  signedBid: gloas.SignedExecutionPayloadBid;
  /** Time in milliseconds from the slot start when the bid was received, negative if received before */
  receivedMs: number;
};

type BuilderEntry = {
  url: string;
  proposerPubkey: BLSPubkey;
  auth: gloas.SignedBuilderRequestAuth;
  stream?: BidStream;
};

export type BuilderBidStreamsModules = {
  config: ChainForkConfig;
  clock: IClock;
  metrics: Metrics | null;
  logger?: Logger;
};

export type BuilderBidStreamsOpts = {
  /** Time in milliseconds from the slot start when the auction ends */
  bidDeadline: number;
  userAgent?: string;
};

/**
 * Receives bids from external builders over WebSockets ahead of block production.
 *
 * Builders are remembered per proposal when the validator submits its builder preferences. Once the parent
 * to build on is known, a stream is opened to each of them shortly before the slot starts. The builder can
 * then update its bid until the auction ends, the latest valid one is used for block production.
 */
export class BuilderBidStreams {
  /** Builders to stream from, by slot of the proposal and `getEntryKey` */
  private readonly entriesBySlot = new Map<Slot, Map<string, BuilderEntry>>();

  constructor(
    private readonly opts: BuilderBidStreamsOpts,
    private readonly modules: BuilderBidStreamsModules
  ) {}

  /** Remember a builder for an upcoming proposal, the caller must ensure `proposerPubkey` is the proposer */
  addBuilder(url: string, proposerPubkey: BLSPubkey, auth: gloas.SignedBuilderRequestAuth): void {
    for (const slot of this.entriesBySlot.keys()) {
      if (slot < this.modules.clock.currentSlot) {
        this.entriesBySlot.delete(slot);
      }
    }

    const {slot, data} = auth.message;
    let entries = this.entriesBySlot.get(slot);
    if (entries === undefined) {
      entries = new Map();
      this.entriesBySlot.set(slot, entries);
    }

    const key = getEntryKey(proposerPubkey, url, data);
    const existing = entries.get(key);
    if (existing === undefined && entries.size >= MAX_BUILDER_ENTRIES) {
      return;
    }
    entries.set(key, {url, proposerPubkey, auth, stream: existing?.stream});
  }

  /** Open a stream to each builder of the proposal, replaces streams opened for a different parent */
  open(context: BidStreamContext): void {
    const {config, clock} = this.modules;
    const {slot, proposerPubkey} = context;
    if (config.getForkName(slot) !== ForkName.gloas) {
      return;
    }

    const slotStartMs = Date.now() - clock.msFromSlot(slot);
    for (const entry of this.entriesBySlot.get(slot)?.values() ?? []) {
      if (!byteArrayEquals(entry.proposerPubkey, proposerPubkey) || entry.stream?.isForParent(context)) {
        continue;
      }
      entry.stream?.cancel();
      entry.stream = new BidStream(
        {
          ...context,
          url: entry.url,
          auth: entry.auth,
          slotStartMs,
          auctionEndMs: slotStartMs + this.opts.bidDeadline,
          userAgent: this.opts.userAgent,
        },
        this.modules
      );
    }
  }

  /**
   * Latest bid streamed by a builder, waits until the auction ends if the stream is connected.
   * The builder is forgotten to not reopen the stream if the next slot is prepared again.
   */
  async takeBid(
    context: BidStreamContext,
    url: string,
    authData: Uint8Array
  ): Promise<StreamedBid | "no_bid" | BidStreamFallbackReason> {
    const entries = this.entriesBySlot.get(context.slot);
    const key = getEntryKey(context.proposerPubkey, url, authData);
    const stream = entries?.get(key)?.stream;
    entries?.delete(key);

    if (stream === undefined) {
      return "no_stream";
    }
    if (!stream.isForParent(context)) {
      stream.cancel();
      return "context_mismatch";
    }
    return stream.takeBid();
  }

  close(): void {
    for (const entries of this.entriesBySlot.values()) {
      for (const {stream} of entries.values()) {
        stream?.cancel();
      }
    }
    this.entriesBySlot.clear();
  }
}

type BidStreamOpts = BidStreamContext & {
  url: string;
  auth: gloas.SignedBuilderRequestAuth;
  slotStartMs: number;
  auctionEndMs: number;
  userAgent?: string;
};

/** Stream of a single builder, connects by itself ahead of the slot and closes once the auction ends */
class BidStream {
  private readonly abortController = new AbortController();
  private readonly finished: Promise<void>;
  private readonly logCtx: {slot: Slot; builder: string};
  private connected = false;
  private failed = false;
  private latestBid: StreamedBid | null = null;

  constructor(
    private readonly opts: BidStreamOpts,
    private readonly modules: BuilderBidStreamsModules
  ) {
    this.logCtx = {slot: opts.slot, builder: toPrintableUrl(opts.url)};
    this.finished = this.run();
  }

  isForParent({parentHash, parentRoot}: BidStreamContext): boolean {
    return byteArrayEquals(this.opts.parentHash, parentHash) && byteArrayEquals(this.opts.parentRoot, parentRoot);
  }

  cancel(): void {
    this.abortController.abort();
  }

  async takeBid(): Promise<StreamedBid | "no_bid" | BidStreamFallbackReason> {
    // Do not wait for a connection, the HTTP request needs the time
    if (!this.connected) {
      this.cancel();
      return "not_connected";
    }
    await this.finished;
    return this.latestBid ?? (this.failed ? "stream_error" : "no_bid");
  }

  private async run(): Promise<void> {
    const {slotStartMs, auctionEndMs} = this.opts;
    const {signal} = this.abortController;
    // If the event loop lagged, bids that arrived in time are read from the socket before the immediate runs
    const auctionTimer = setTimeout(() => setImmediate(() => this.cancel()), Math.max(0, auctionEndMs - Date.now()));

    try {
      await sleep(Math.max(0, slotStartMs - STREAM_LEAD_MS - Date.now()), signal);

      for (let backoffMs = RETRY_BACKOFF_MS; auctionEndMs - Date.now() > MIN_STREAM_WINDOW_MS; backoffMs *= 2) {
        const {retry} = await this.stream();
        if (!retry) {
          return;
        }
        await sleep(backoffMs, signal);
      }
    } catch (e) {
      if (!isErrorAborted(e)) {
        this.modules.logger?.warn("Builder bid stream failed", this.logCtx, e as Error);
      }
    } finally {
      clearTimeout(auctionTimer);
    }
  }

  /** Connect to the builder and receive bids until the stream ends */
  private stream(): Promise<{retry: boolean}> {
    const {opts} = this;
    const {metrics, logger, clock} = this.modules;
    const {signal} = this.abortController;

    return new Promise((resolve) => {
      const nowMs = Date.now();
      const ws = new WebSocket(getBidStreamUrl(opts), {
        headers: {
          "Eth-Consensus-Version": ForkName.gloas,
          "X-Request-Auth": Buffer.from(ssz.gloas.SignedBuilderRequestAuth.serialize(opts.auth)).toString("base64"),
          "Date-Milliseconds": String(nowMs),
          "X-Timeout-Ms": String(Math.max(0, Math.floor(opts.auctionEndMs - nowMs))),
          ...(opts.userAgent ? {"User-Agent": opts.userAgent} : {}),
        },
        maxPayload: MAX_MESSAGE_SIZE,
        maxFragments: MAX_FRAGMENTS_PER_MESSAGE,
        perMessageDeflate: false,
      });
      let messageCount = 0;

      const end = ({retry} = {retry: false}): void => {
        signal.removeEventListener("abort", onAbort);
        ws.removeAllListeners();
        // Closing emits an error if the handshake is not completed
        ws.on("error", () => {});
        // Do not wait for the builder to confirm the close, everything it sends until then has to be processed
        ws.close();
        ws.terminate();
        if (this.connected) {
          metrics?.builderApi.bidStreamsActive.dec();
        }
        resolve({retry});
      };

      const onAbort = (): void => end();
      signal.addEventListener("abort", onAbort, {once: true});

      ws.on("open", () => {
        this.connected = true;
        metrics?.builderApi.bidStreamHandshakes.inc({outcome: "accepted"});
        metrics?.builderApi.bidStreamsActive.inc();
      });

      ws.on("unexpected-response", (_req, {statusCode = 0}) => {
        const outcome = getHandshakeOutcome(statusCode);
        metrics?.builderApi.bidStreamHandshakes.inc({outcome});
        const isRejected = outcome === "bad_request" || outcome === "refused";
        logger?.[isRejected ? "warn" : "debug"]("Builder did not accept bid stream", {
          ...this.logCtx,
          outcome,
          statusCode,
        });
        end({retry: outcome === "unavailable"});
      });

      const onMessage = (): void => {
        messageCount++;
        if (messageCount >= MAX_MESSAGES_PER_STREAM) {
          logger?.warn("Closing builder bid stream, too many messages", this.logCtx);
          end();
        }
      };
      ws.on("ping", onMessage);
      ws.on("pong", onMessage);
      ws.on("message", (data: Buffer, isBinary) => {
        const result = isBinary ? parseBidMessage(data, opts, this.modules.config) : "text";
        if (typeof result === "string") {
          metrics?.builderApi.bidStreamFrames.inc({outcome: result});
          logger?.debug("Ignoring invalid message on builder bid stream", {...this.logCtx, reason: result});
        } else {
          metrics?.builderApi.bidStreamFrames.inc({outcome: "valid"});
          this.latestBid = {signedBid: result, receivedMs: clock.msFromSlot(opts.slot)};
        }
        onMessage();
      });

      ws.on("error", (e) => {
        if (this.connected) {
          this.failed = true;
        } else {
          metrics?.builderApi.bidStreamHandshakes.inc({outcome: "connect_error"});
        }
        logger?.debug("Builder bid stream error", {...this.logCtx, connected: this.connected}, e);
        end({retry: !this.connected});
      });

      ws.on("close", (code) => {
        // A builder without a bid closes normally, there is no need to request it again
        this.failed = code !== 1000 && code !== 1005;
        logger?.debug("Builder closed bid stream", {...this.logCtx, code});
        end();
      });
    });
  }
}

function getEntryKey(proposerPubkey: BLSPubkey, url: string, authData: Uint8Array): string {
  return `${toPubkeyHex(proposerPubkey)}-${url}-${toHex(authData)}`;
}

function getBidStreamUrl({url, slot, parentHash, parentRoot, proposerPubkey}: BidStreamOpts): string {
  const streamUrl = new URL(url);
  streamUrl.protocol = streamUrl.protocol === "https:" ? "wss:" : "ws:";
  streamUrl.hash = "";
  streamUrl.pathname = `${streamUrl.pathname.replace(/\/+$/, "")}/eth/v1/builder/execution_payload_bid_stream/${slot}/${toRootHex(parentHash)}/${toRootHex(parentRoot)}/${toPubkeyHex(proposerPubkey)}`;
  return streamUrl.toString();
}

function getHandshakeOutcome(statusCode: number): BidStreamHandshakeOutcome {
  if (statusCode >= 200 && statusCode < 300) return "no_stream";
  if (statusCode === 400) return "bad_request";
  if (statusCode === 404 || statusCode === 405) return "unsupported";
  if (statusCode === 408 || statusCode === 429 || statusCode >= 500) return "unavailable";
  return "refused";
}

/**
 * Only checks what is required to not replace a usable bid with one that can never be included,
 * the bid used for block production is fully validated like any other bid.
 */
function parseBidMessage(
  data: Buffer,
  {slot, parentHash, parentRoot}: BidStreamContext,
  config: ChainForkConfig
): gloas.SignedExecutionPayloadBid | InvalidMessageReason {
  if (data[0] !== BID_MESSAGE_TYPE) return "unknown_type";
  if (data[1] !== GLOAS_FORK_BYTE) return "wrong_fork";

  let signedBid: gloas.SignedExecutionPayloadBid;
  try {
    signedBid = ssz.gloas.SignedExecutionPayloadBid.deserialize(
      new Uint8Array(data.buffer, data.byteOffset + 2, data.byteLength - 2)
    );
  } catch {
    return "decode_failed";
  }

  const bid = signedBid.message;
  if (
    bid.slot !== slot ||
    !byteArrayEquals(bid.parentBlockHash, parentHash) ||
    !byteArrayEquals(bid.parentBlockRoot, parentRoot)
  ) {
    return "context_mismatch";
  }
  if (
    byteArrayEquals(bid.blockHash, bid.parentBlockHash) ||
    bid.blobKzgCommitments.length > config.getMaxBlobsPerBlock(computeEpochAtSlot(slot))
  ) {
    return "invalid_bid";
  }
  return signedBid;
}
