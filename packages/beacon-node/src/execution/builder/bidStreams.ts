import WebSocket from "ws";
import {ChainForkConfig} from "@lodestar/config";
import {Logger} from "@lodestar/logger";
import {ForkPostGloas, ForkSeq, MAX_BUILDER_ENTRIES, isForkPostGloas} from "@lodestar/params";
import {BLSPubkey, Root, Slot, gloas, ssz, sszTypesFor} from "@lodestar/types";
import {byteArrayEquals, isErrorAborted, sleep, toHex, toPrintableUrl, toPubkeyHex, toRootHex} from "@lodestar/utils";
import {Metrics} from "../../metrics/metrics.js";
import {IClock} from "../../util/clock.js";

// Bids are sent as binary messages `[message type][fork][SSZ SignedExecutionPayloadBid]`, same format as
// implemented by Commit-Boost (Commit-Boost/commit-boost-client#509) and Lighthouse (sigp/lighthouse#10418)
const BID_MESSAGE_TYPE = 0x01;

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

type InvalidMessageReason = "text" | "unknown_type" | "wrong_fork" | "decode_failed" | "context_mismatch";

export type BidStreamMessageOutcome = "valid" | InvalidMessageReason;

/** Reasons to request the bid over HTTP instead */
export type BidStreamFallbackReason = "no_stream" | "context_mismatch" | "not_connected" | "ended_early";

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
    const fork = config.getForkName(slot);
    if (!isForkPostGloas(fork)) {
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
          fork,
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
   * Latest bid streamed by a builder, waits until the auction ends or `cutoffMs` into the slot if
   * the stream is connected. Same as in Commit-Boost, the bid must not be requested over HTTP if
   * the stream ends without one while waiting. The builder is forgotten to not reopen the stream
   * if the next slot is prepared again.
   */
  async takeBid(
    context: BidStreamContext,
    url: string,
    authData: Uint8Array,
    cutoffMs: number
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
    return stream.takeBid(cutoffMs);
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
  fork: ForkPostGloas;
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
  private endedWithoutBid = false;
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

  async takeBid(cutoffMs: number): Promise<StreamedBid | "no_bid" | BidStreamFallbackReason> {
    // Do not wait for a connection, the HTTP request needs the time
    if (!this.connected) {
      this.cancel();
      return "not_connected";
    }
    // Streams are opened ahead of block production, the builder still gets the full bid deadline over HTTP
    if (this.endedWithoutBid) {
      return "ended_early";
    }
    const remainingMs = cutoffMs - this.modules.clock.msFromSlot(this.opts.slot);
    if (remainingMs <= 0) {
      this.cancel();
      await this.finished;
      return this.latestBid ?? "no_bid";
    }
    // Normally the auction timer ends the stream before the cutoff, cap it here if cutoffMs is earlier
    const cutoffTimer =
      Date.now() + remainingMs < this.opts.auctionEndMs
        ? setTimeout(() => setImmediate(() => this.cancel()), remainingMs)
        : null;
    try {
      await this.finished;
    } finally {
      if (cutoffTimer !== null) clearTimeout(cutoffTimer);
    }
    return this.latestBid ?? "no_bid";
  }

  private async run(): Promise<void> {
    const {slotStartMs, auctionEndMs} = this.opts;
    const {signal} = this.abortController;
    // If the event loop lagged, bids that arrived in time are read from the socket before the immediate runs
    const auctionTimer = setTimeout(() => setImmediate(() => this.cancel()), Math.max(0, auctionEndMs - Date.now()));

    try {
      await sleep(Math.max(0, slotStartMs - STREAM_LEAD_MS - Date.now()), signal);

      for (
        let backoffMs = RETRY_BACKOFF_MS;
        !signal.aborted && auctionEndMs - Date.now() > MIN_STREAM_WINDOW_MS;
        backoffMs *= 2
      ) {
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

  private stream(): Promise<{retry: boolean}> {
    const {opts} = this;
    const {metrics, logger, clock} = this.modules;
    const {signal} = this.abortController;
    if (signal.aborted) {
      return Promise.resolve({retry: false});
    }

    return new Promise((resolve) => {
      const nowMs = Date.now();
      const ws = new WebSocket(getBidStreamUrl(opts), {
        headers: {
          "Eth-Consensus-Version": opts.fork,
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
          this.endedWithoutBid = this.latestBid === null && !signal.aborted;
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
        const result = isBinary ? parseBidMessage(data, opts) : "text";
        if (typeof result === "string") {
          metrics?.builderApi.bidStreamMessages.inc({outcome: result});
          logger?.debug("Ignoring invalid message on builder bid stream", {...this.logCtx, reason: result});
        } else {
          metrics?.builderApi.bidStreamMessages.inc({outcome: "valid"});
          this.latestBid = {signedBid: result, receivedMs: clock.msFromSlot(opts.slot)};
        }
        onMessage();
      });

      ws.on("error", (e) => {
        if (!this.connected) {
          metrics?.builderApi.bidStreamHandshakes.inc({outcome: "connect_error"});
        }
        logger?.debug("Builder bid stream error", {...this.logCtx, connected: this.connected}, e);
        end({retry: !this.connected});
      });

      ws.on("close", (code) => {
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

/** Same checks as Commit-Boost, block production fully validates the latest bid like any other bid */
function parseBidMessage(
  data: Buffer,
  {fork, slot, parentHash, parentRoot}: BidStreamOpts
): gloas.SignedExecutionPayloadBid | InvalidMessageReason {
  if (data[0] !== BID_MESSAGE_TYPE) return "unknown_type";
  if (data[1] !== ForkSeq[fork]) return "wrong_fork";

  let signedBid: gloas.SignedExecutionPayloadBid;
  try {
    signedBid = sszTypesFor(fork).SignedExecutionPayloadBid.deserialize(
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
  return signedBid;
}
