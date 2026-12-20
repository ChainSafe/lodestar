import type {ClientRequest, IncomingMessage} from "node:http";
import type {Socket} from "node:net";
import WebSocket, {type RawData} from "ws";
import {ChainForkConfig} from "@lodestar/config";
import {Logger} from "@lodestar/logger";
import {ForkName, ForkPostGloas, MAX_BUILDER_ENTRIES, SLOTS_PER_EPOCH, isForkPostGloas} from "@lodestar/params";
import {computeEpochAtSlot} from "@lodestar/state-transition";
import {BLSPubkey, PubkeyHex, Root, RootHex, Slot, gloas, ssz, sszTypesFor} from "@lodestar/types";
import {
  ErrorAborted,
  byteArrayEquals,
  isErrorAborted,
  toHex,
  toPrintableUrl,
  toPubkeyHex,
  toRootHex,
} from "@lodestar/utils";
import {Metrics} from "../../metrics/metrics.js";
import {IClock} from "../../util/clock.js";

/** Binary frame prefix message type for bid updates (Commit-Boost / Lighthouse wire format). */
const BID_MESSAGE_TYPE = 0x01;
/** Prefix length: 1 byte message type + 1 byte fork wire identifier. */
const FRAME_PREFIX_LEN = 2;
/**
 * Explicit mapping of supported forks to wire fork bytes (Commit-Boost PR #509 / Lighthouse PR #10418).
 * Only forks with an agreed streaming wire format are enabled.
 */
const SUPPORTED_FORK_BYTES: Partial<Record<ForkName, number>> = {
  [ForkName.gloas]: 0x07,
};
/** Largest WebSocket message accepted from a builder (a Gloas bid is at most a few KB). */
const DEFAULT_MAX_MESSAGE_SIZE = 64 * 1024;
/** Maximum messages (of any type, including pings/pongs) accepted on one stream before closing. */
const DEFAULT_MAX_MESSAGES_PER_STREAM = 1024;
/** Maximum raw bytes read from the socket on one stream (bounds continuation-frame floods). */
const DEFAULT_MAX_BYTES_PER_STREAM = 8 * 1024 * 1024;
/** Global cap on stored builder_preferences entries across all upcoming slots. */
const MAX_STORED_BUILDER_PREFERENCES = 8192;
/** How far before the proposal slot start a stream connects, keeping handshake RTT off the critical path. */
const DEFAULT_STREAM_LEAD_MS = 1000;
/** Least time remaining before the auction end to attempt a new connection. */
const DEFAULT_MIN_STREAM_WINDOW_MS = 250;
/** Extra time a stream keeps reading past the auction end for late block production or in-flight frames. */
const DEFAULT_READ_GRACE_MS = 500;

const DEFAULT_INITIAL_RECONNECT_BACKOFF_MS = 100;
const DEFAULT_MAX_RECONNECT_BACKOFF_MS = 1600;
const MAX_CONNECT_ATTEMPTS = 5;
const CLOSE_TIMEOUT_MS = 100;
const REJECTION_BODY_TIMEOUT_MS = 100;
const MAX_LOGGED_REASON_BYTES = 256;
const WS_CLOSE_NORMAL = 1000;
const WS_CLOSE_NO_STATUS = 1005;
const WS_CLOSE_POLICY_VIOLATION = 1008;

/** DNS lookup failures that should not be retried, avoiding tying up libuv's thread pool. */
const NON_RETRYABLE_DNS_CODES = new Set(["ENOTFOUND", "EAI_NONAME"]);

const HEADER_CONSENSUS_VERSION = "Eth-Consensus-Version";
const HEADER_REQUEST_AUTH = "X-Request-Auth";
const HEADER_DATE_MILLISECONDS = "Date-Milliseconds";
const HEADER_TIMEOUT_MS = "X-Timeout-Ms";

export type BidStreamHandshakeOutcome =
  | "accepted"
  | "no_stream"
  | "bad_request"
  | "refused"
  | "unsupported"
  | "unavailable"
  | "connect_error"
  | "timeout";

export type BidStreamFrameOutcome =
  | "valid"
  | "too_short"
  | "unknown_type"
  | "wrong_fork"
  | "decode_failed"
  | "context_mismatch"
  | "invalid_bid"
  | "text"
  | "oversized";

/** Reasons why a stream entry falls back to an HTTP `getExecutionPayloadBid` request. */
export type BidStreamFallbackReason =
  | "no_stream"
  | "auth_mismatch"
  | "context_mismatch"
  | "not_connected"
  | "stream_error";

export type BidStreamContext = {
  slot: Slot;
  parentHash: Root;
  parentRoot: Root;
  proposerPubkey: BLSPubkey;
};

export type StreamBid = {
  signedBid: gloas.SignedExecutionPayloadBid;
  /** Time in milliseconds from the slot start when the bid was received */
  receivedMs: number;
  /** Unix timestamp in milliseconds when the bid was received */
  receivedAtMs: number;
};

export type StreamTakeResult =
  | {ok: true; bid: StreamBid}
  | {ok: false; reason: "no_bid"; retryHttp: false}
  | {ok: false; reason: BidStreamFallbackReason; retryHttp: true};

export type BuilderBidStreamsOpts = {
  /** Time in milliseconds past slot start when the stream auction ends */
  bidDeadline: number;
  userAgent?: string;
  streamLeadMs?: number;
  minStreamWindowMs?: number;
  readGraceMs?: number;
  maxMessageSize?: number;
  maxMessagesPerStream?: number;
  maxBytesPerStream?: number;
  initialReconnectBackoffMs?: number;
  maxReconnectBackoffMs?: number;
};

type StoredBuilderPreference = {
  url: string;
  proposerPubkey: BLSPubkey;
  auth: gloas.SignedBuilderRequestAuth;
};

enum StreamStatus {
  Pending = "pending",
  Connected = "connected",
  RefusedForParent = "refused_for_parent",
  RefusedForProposal = "refused_for_proposal",
}

type StreamEndReason =
  | "builder_close"
  | "read_error"
  | "oversized_message"
  | "byte_limit"
  | "too_many_messages"
  | "auction_end"
  | "closed_by_production_or_new_parent";

type ConnectResult =
  | {ok: true; readPromise: Promise<StreamEndReason>}
  | {ok: false; aborted: true}
  | {
      ok: false;
      aborted: false;
      outcome: BidStreamHandshakeOutcome;
      retry: boolean;
      refusedStatus?: StreamStatus;
      statusCode?: number;
      reason?: string;
    };

/** Shared key identifying a unique `(url, auth.message.data)` entry within a proposal. */
export function getBidRequestKey(url: string, authData: Uint8Array): string {
  return `${url}-${toHex(authData)}`;
}

/** Build the `ws(s)://` bid stream URL from a builder's `http(s)://` base URL. */
export function buildBidStreamUrl(
  builderUrl: string,
  slot: Slot,
  parentHashHex: RootHex,
  parentRootHex: RootHex,
  proposerPubkeyHex: PubkeyHex
): string {
  const url = new URL(builderUrl);
  if (url.protocol === "http:") {
    url.protocol = "ws:";
  } else if (url.protocol === "https:") {
    url.protocol = "wss:";
  } else {
    throw Error(`Unsupported builder url protocol: ${url.protocol}`);
  }
  url.hash = "";
  const basePath = url.pathname.replace(/\/+$/, "");
  url.pathname = `${basePath}/eth/v1/builder/execution_payload_bid_stream/${slot}/${parentHashHex}/${parentRootHex}/${proposerPubkeyHex}`;
  return url.toString();
}

/**
 * Manages proactive WebSocket bid streams for Gloas external builders.
 *
 * Preferences submitted via `submitBuilderPreferences` are cached for upcoming proposals. Once
 * `PrepareNextSlotScheduler` determines the parent for a proposal slot, streams connect before
 * slot start and receive `[0x01][fork_byte][SSZ SignedExecutionPayloadBid]` frames until the
 * slot's `bidDeadline`. Each valid frame replaces the previous one.
 */
export class BuilderBidStreams {
  private readonly bidDeadline: number;
  private readonly userAgent?: string;
  private readonly streamLeadMs: number;
  private readonly minStreamWindowMs: number;
  private readonly readGraceMs: number;
  private readonly maxMessageSize: number;
  private readonly maxMessagesPerStream: number;
  private readonly maxBytesPerStream: number;
  private readonly initialReconnectBackoffMs: number;
  private readonly maxReconnectBackoffMs: number;

  private closed = false;
  private readonly preferences = new Map<Slot, Map<PubkeyHex, Map<string, StoredBuilderPreference>>>();
  private readonly streams = new Map<Slot, Map<PubkeyHex, Map<string, StreamSession>>>();
  /** Tracks every live session (including detached ones in `waitAndTake`) so `close()` cancels all of them. */
  private readonly activeSessions = new Set<StreamSession>();

  constructor(
    opts: BuilderBidStreamsOpts,
    private readonly config: ChainForkConfig,
    private readonly clock: IClock,
    private readonly metrics: Metrics | null = null,
    private readonly logger?: Logger
  ) {
    this.bidDeadline = opts.bidDeadline;
    this.userAgent = opts.userAgent;
    this.streamLeadMs = opts.streamLeadMs ?? DEFAULT_STREAM_LEAD_MS;
    this.minStreamWindowMs = opts.minStreamWindowMs ?? DEFAULT_MIN_STREAM_WINDOW_MS;
    this.readGraceMs = opts.readGraceMs ?? DEFAULT_READ_GRACE_MS;
    this.maxMessageSize = opts.maxMessageSize ?? DEFAULT_MAX_MESSAGE_SIZE;
    this.maxMessagesPerStream = opts.maxMessagesPerStream ?? DEFAULT_MAX_MESSAGES_PER_STREAM;
    this.maxBytesPerStream = opts.maxBytesPerStream ?? DEFAULT_MAX_BYTES_PER_STREAM;
    this.initialReconnectBackoffMs = opts.initialReconnectBackoffMs ?? DEFAULT_INITIAL_RECONNECT_BACKOFF_MS;
    this.maxReconnectBackoffMs = opts.maxReconnectBackoffMs ?? DEFAULT_MAX_RECONNECT_BACKOFF_MS;
  }

  /**
   * Store a builder preference entry for an upcoming proposal within
   * `[currentSlot, currentSlot + 2 * SLOTS_PER_EPOCH]`. Replaces an earlier entry for the same
   * `(slot, proposerPubkey, url, auth.message.data)` key.
   */
  storePreference(url: string, proposerPubkey: BLSPubkey, auth: gloas.SignedBuilderRequestAuth): boolean {
    if (this.closed) {
      return false;
    }

    const currentSlot = this.clock.currentSlot;
    this.prunePreferences(currentSlot);

    const slot = auth.message.slot;
    const maxSlot = currentSlot + SLOTS_PER_EPOCH * 2;
    if (slot < currentSlot || slot > maxSlot) {
      return false;
    }

    const pubkeyHex = toPubkeyHex(proposerPubkey);
    const entryKey = getBidRequestKey(url, auth.message.data);

    let slotMap = this.preferences.get(slot);
    let proposalMap = slotMap?.get(pubkeyHex);

    if (proposalMap === undefined || !proposalMap.has(entryKey)) {
      if (proposalMap !== undefined && proposalMap.size >= MAX_BUILDER_ENTRIES) {
        this.logger?.debug("Ignoring builder preference above per-proposal limit", {
          slot,
          builder: toPrintableUrl(url),
        });
        return false;
      }
      if (this.countStoredPreferences() >= MAX_STORED_BUILDER_PREFERENCES) {
        this.logger?.debug("Ignoring builder preference above global limit", {
          slot,
          builder: toPrintableUrl(url),
        });
        return false;
      }
    }

    if (slotMap === undefined) {
      slotMap = new Map();
      this.preferences.set(slot, slotMap);
    }
    if (proposalMap === undefined) {
      proposalMap = new Map();
      slotMap.set(pubkeyHex, proposalMap);
    }

    proposalMap.set(entryKey, {url, proposerPubkey, auth});
    return true;
  }

  /**
   * Open bid streams for all stored preference entries of `ctx.proposerPubkey` at `ctx.slot` that
   * are not already streaming this parent. A stream for a different parent is cancelled and replaced.
   */
  openStreams(ctx: BidStreamContext): number {
    if (this.closed) {
      return 0;
    }

    const fork = this.config.getForkName(ctx.slot);
    const expectedForkByte = SUPPORTED_FORK_BYTES[fork];
    if (!isForkPostGloas(fork) || expectedForkByte === undefined) {
      return 0;
    }

    const currentSlot = this.clock.currentSlot;
    this.prune(currentSlot);

    const pubkeyHex = toPubkeyHex(ctx.proposerPubkey);
    const proposalPrefs = this.preferences.get(ctx.slot)?.get(pubkeyHex);
    if (proposalPrefs === undefined || proposalPrefs.size === 0) {
      return 0;
    }

    const nowMs = Date.now();
    const slotStartMs = nowMs - this.clock.msFromSlot(ctx.slot, nowMs);
    const auctionEndMs = slotStartMs + this.bidDeadline;
    if (auctionEndMs - nowMs < this.minStreamWindowMs) {
      return 0;
    }

    const parentHashHex = toRootHex(ctx.parentHash);
    const parentRootHex = toRootHex(ctx.parentRoot);
    const maxBlobsPerBlock = this.config.getMaxBlobsPerBlock(computeEpochAtSlot(ctx.slot));
    let slotStreams = this.streams.get(ctx.slot);
    if (slotStreams === undefined) {
      slotStreams = new Map();
      this.streams.set(ctx.slot, slotStreams);
    }
    let proposalStreams = slotStreams.get(pubkeyHex);
    if (proposalStreams === undefined) {
      proposalStreams = new Map();
      slotStreams.set(pubkeyHex, proposalStreams);
    }

    let opened = 0;
    for (const [entryKey, pref] of proposalPrefs) {
      const existing = proposalStreams.get(entryKey);
      if (existing !== undefined && authEquals(existing.auth, pref.auth)) {
        if (
          existing.status === StreamStatus.RefusedForProposal ||
          existing.sameParent(ctx.parentHash, ctx.parentRoot)
        ) {
          continue;
        }
        existing.cancel();
      } else if (existing !== undefined) {
        existing.cancel();
      }

      let wsUrl: string;
      try {
        wsUrl = buildBidStreamUrl(pref.url, ctx.slot, parentHashHex, parentRootHex, pubkeyHex);
      } catch (e) {
        this.logger?.warn(
          "Unable to build builder bid stream url",
          {slot: ctx.slot, builder: toPrintableUrl(pref.url)},
          e as Error
        );
        continue;
      }

      const session = new StreamSession(
        {
          url: pref.url,
          wsUrl,
          slot: ctx.slot,
          fork,
          expectedForkByte,
          maxBlobsPerBlock,
          parentHash: ctx.parentHash,
          parentRoot: ctx.parentRoot,
          auth: pref.auth,
          slotStartMs,
          auctionEndMs,
          streamLeadMs: this.streamLeadMs,
          minStreamWindowMs: this.minStreamWindowMs,
          readGraceMs: this.readGraceMs,
          maxMessageSize: this.maxMessageSize,
          maxMessagesPerStream: this.maxMessagesPerStream,
          maxBytesPerStream: this.maxBytesPerStream,
          initialReconnectBackoffMs: this.initialReconnectBackoffMs,
          maxReconnectBackoffMs: this.maxReconnectBackoffMs,
          userAgent: this.userAgent,
          onDone: () => this.activeSessions.delete(session),
        },
        this.clock,
        this.metrics,
        this.logger
      );
      this.activeSessions.add(session);
      proposalStreams.set(entryKey, session);
      session.start();
      opened += 1;
    }

    if (opened > 0) {
      this.logger?.debug("Opened builder bid streams", {
        slot: ctx.slot,
        parentRoot: parentRootHex,
        parentHash: parentHashHex,
        opened,
      });
    }
    return opened;
  }

  /**
   * Detach all streams and stored preferences for `(slot, proposerPubkey)` at block production.
   * Forgetting the preferences first prevents a late re-prepare from reopening streams for this slot.
   */
  takeProposalStreams(slot: Slot, proposerPubkey: BLSPubkey): Map<string, StreamSession> {
    const pubkeyHex = toPubkeyHex(proposerPubkey);
    const slotPrefs = this.preferences.get(slot);
    if (slotPrefs !== undefined) {
      slotPrefs.delete(pubkeyHex);
      if (slotPrefs.size === 0) {
        this.preferences.delete(slot);
      }
    }

    const slotStreams = this.streams.get(slot);
    const proposalStreams = slotStreams?.get(pubkeyHex);
    if (slotStreams !== undefined) {
      slotStreams.delete(pubkeyHex);
      if (slotStreams.size === 0) {
        this.streams.delete(slot);
      }
    }
    return proposalStreams ?? new Map();
  }

  /**
   * Cancel active stream sessions for `slot` while keeping stored preferences intact, so a later
   * re-prepare (e.g. after the circuit breaker deactivates) can reopen streams for the slot.
   */
  cancelStreams(slot: Slot): void {
    const slotStreams = this.streams.get(slot);
    if (slotStreams !== undefined) {
      this.streams.delete(slot);
      for (const proposalStreams of slotStreams.values()) {
        for (const session of proposalStreams.values()) {
          session.cancel();
        }
      }
    }
  }

  /**
   * Close any open streams and forget stored preferences for `slot` (optionally scoped to one proposer).
   * Used when block production skips direct builder bids (e.g. circuit breaker active or no builders).
   */
  closeStreams(slot: Slot, proposerPubkey?: BLSPubkey): void {
    if (proposerPubkey !== undefined) {
      const taken = this.takeProposalStreams(slot, proposerPubkey);
      for (const session of taken.values()) {
        session.cancel();
      }
      return;
    }

    this.preferences.delete(slot);
    this.cancelStreams(slot);
  }

  /** Cancel all live streams (including detached sessions in block production) and prevent new ones on shutdown. */
  close(): void {
    this.closed = true;
    this.preferences.clear();
    this.streams.clear();
    for (const session of this.activeSessions) {
      session.cancel();
    }
    this.activeSessions.clear();
  }

  private prune(currentSlot: Slot): void {
    this.prunePreferences(currentSlot);
    for (const [slot, slotStreams] of this.streams) {
      if (slot < currentSlot) {
        this.streams.delete(slot);
        for (const proposalStreams of slotStreams.values()) {
          for (const session of proposalStreams.values()) {
            session.cancel();
          }
        }
      }
    }
  }

  private prunePreferences(currentSlot: Slot): void {
    for (const slot of this.preferences.keys()) {
      if (slot < currentSlot) {
        this.preferences.delete(slot);
      }
    }
  }

  private countStoredPreferences(): number {
    let total = 0;
    for (const slotMap of this.preferences.values()) {
      for (const proposalMap of slotMap.values()) {
        total += proposalMap.size;
      }
    }
    return total;
  }
}

type StreamSessionParams = {
  url: string;
  wsUrl: string;
  slot: Slot;
  fork: ForkPostGloas;
  expectedForkByte: number;
  maxBlobsPerBlock: number;
  parentHash: Root;
  parentRoot: Root;
  auth: gloas.SignedBuilderRequestAuth;
  slotStartMs: number;
  auctionEndMs: number;
  streamLeadMs: number;
  minStreamWindowMs: number;
  readGraceMs: number;
  maxMessageSize: number;
  maxMessagesPerStream: number;
  maxBytesPerStream: number;
  initialReconnectBackoffMs: number;
  maxReconnectBackoffMs: number;
  userAgent?: string;
  onDone: () => void;
};

/**
 * Single builder bid stream session: connects ahead of slot start, retries transient failures with
 * backoff, keeps the latest valid bid for its slot/parent, and closes on deadline or cancellation.
 */
export class StreamSession {
  readonly url: string;
  readonly slot: Slot;
  readonly parentHash: Root;
  readonly parentRoot: Root;
  readonly auth: gloas.SignedBuilderRequestAuth;
  readonly auctionEndMs: number;

  status: StreamStatus = StreamStatus.Pending;
  latest: StreamBid | undefined = undefined;
  done = false;

  private readonly abortController = new AbortController();
  private readonly finishedPromise: Promise<void>;
  private resolveFinished!: () => void;
  private readonly authHeaderBase64: string;
  private endReason: StreamEndReason | null = null;
  private ws: WebSocket | null = null;

  constructor(
    private readonly params: StreamSessionParams,
    private readonly clock: IClock,
    private readonly metrics: Metrics | null,
    private readonly logger?: Logger
  ) {
    this.url = params.url;
    this.slot = params.slot;
    this.parentHash = params.parentHash;
    this.parentRoot = params.parentRoot;
    this.auth = params.auth;
    this.auctionEndMs = params.auctionEndMs;
    this.authHeaderBase64 = Buffer.from(ssz.gloas.SignedBuilderRequestAuth.serialize(params.auth)).toString("base64");
    this.finishedPromise = new Promise<void>((resolve) => {
      this.resolveFinished = resolve;
    });
  }

  sameParent(parentHash: Root, parentRoot: Root): boolean {
    return byteArrayEquals(this.parentHash, parentHash) && byteArrayEquals(this.parentRoot, parentRoot);
  }

  start(): void {
    void this.run();
  }

  /**
   * Collect this stream's result for block production and close the session.
   *
   * Sessions that have not connected yet are cancelled immediately so HTTP fallback receives the
   * full `bidDeadline`. Connected sessions stay open until `auctionEndMs` (or early builder close)
   * so late bid revisions are captured.
   */
  async waitAndTake(
    auth: gloas.SignedBuilderRequestAuth,
    parentHash: Root,
    parentRoot: Root
  ): Promise<StreamTakeResult> {
    if (!authEquals(this.auth, auth)) {
      this.cancel();
      return {ok: false, reason: "auth_mismatch", retryHttp: true};
    }
    if (!this.sameParent(parentHash, parentRoot)) {
      this.cancel();
      return {ok: false, reason: "context_mismatch", retryHttp: true};
    }

    // Never burn the HTTP fallback budget waiting on a stream that failed or hasn't connected yet
    if (this.status !== StreamStatus.Connected) {
      this.cancel();
      return {ok: false, reason: "not_connected", retryHttp: true};
    }

    if (!this.done) {
      const msUntilDeadline = Math.max(0, this.auctionEndMs - Date.now());
      let deadlineWon = false;
      if (msUntilDeadline > 0) {
        const waitAbort = new AbortController();
        try {
          await Promise.race([
            this.finishedPromise,
            sleepUnref(msUntilDeadline, waitAbort.signal)
              .then(() => {
                deadlineWon = true;
              })
              .catch(() => undefined),
          ]);
        } finally {
          waitAbort.abort();
        }
      } else {
        deadlineWon = true;
      }

      if (deadlineWon && !this.done) {
        // Yield one I/O poll cycle before removing message listeners so frames already buffered
        // in the socket during event-loop lag (e.g. regen / local block prep) are delivered first.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      this.cancel();
    }

    if (this.latest !== undefined) {
      return {ok: true, bid: this.latest};
    }
    // Recover via HTTP if an established stream dropped due to a transport error before any bid arrived
    if (this.endReason === "read_error") {
      return {ok: false, reason: "stream_error", retryHttp: true};
    }
    return {ok: false, reason: "no_bid", retryHttp: false};
  }

  cancel(): void {
    if (!this.abortController.signal.aborted) {
      this.abortController.abort();
    }
    if (this.ws !== null) {
      closeGracefully(this.ws);
      this.ws = null;
    }
  }

  private async run(): Promise<void> {
    const {signal} = this.abortController;
    // Hard upper bound so a session can never outlive its slot even if block production never runs
    const hardStopMs = Math.max(0, this.auctionEndMs + this.params.readGraceMs - Date.now());
    const hardStopTimer = setTimeout(() => this.cancel(), hardStopMs);
    hardStopTimer.unref();

    try {
      const untilConnectMs = Math.max(0, this.params.slotStartMs - this.params.streamLeadMs - Date.now());
      if (untilConnectMs > 0) {
        await sleepUnref(untilConnectMs, signal);
      }

      let backoffMs = this.params.initialReconnectBackoffMs;
      let attempts = 0;
      while (!signal.aborted && attempts < MAX_CONNECT_ATTEMPTS) {
        const remainingMs = this.auctionEndMs - Date.now();
        const attemptTimeoutMs = remainingMs - this.params.minStreamWindowMs;
        if (attemptTimeoutMs <= 0) {
          return;
        }

        attempts += 1;
        const result = await this.connectOnce(attemptTimeoutMs);
        if (result.ok) {
          const reason = await result.readPromise;
          this.endReason = reason;
          this.logger?.debug("Builder bid stream ended", {
            slot: this.slot,
            builder: toPrintableUrl(this.url),
            reason,
          });
          return;
        }
        if (result.aborted) {
          return;
        }

        this.metrics?.builderApi.bidStreamHandshakes.inc({outcome: result.outcome});

        if (!result.retry) {
          this.status = result.refusedStatus ?? StreamStatus.RefusedForProposal;
          if (result.outcome === "unsupported") {
            this.logger?.info("Builder does not serve bid streams; using HTTP", {
              slot: this.slot,
              builder: toPrintableUrl(this.url),
              status: result.statusCode,
            });
          } else if (result.outcome !== "no_stream") {
            this.logger?.warn("Builder refused bid stream; using HTTP", {
              slot: this.slot,
              builder: toPrintableUrl(this.url),
              status: result.statusCode,
              reason: result.reason ?? "",
            });
          }
          return;
        }

        const waitMs = Math.min(backoffMs, Math.max(0, this.auctionEndMs - Date.now()));
        if (waitMs <= 0) {
          return;
        }
        await sleepUnref(waitMs, signal);
        backoffMs = Math.min(backoffMs * 2, this.params.maxReconnectBackoffMs);
      }
    } catch (e) {
      if (!isErrorAborted(e)) {
        this.logger?.debug(
          "Builder bid stream loop stopped with error",
          {slot: this.slot, builder: toPrintableUrl(this.url)},
          e as Error
        );
      }
    } finally {
      clearTimeout(hardStopTimer);
      this.done = true;
      this.params.onDone();
      this.resolveFinished();
    }
  }

  private connectOnce(attemptTimeoutMs: number): Promise<ConnectResult> {
    const {signal} = this.abortController;
    if (signal.aborted) {
      return Promise.resolve({ok: false, aborted: true});
    }

    const nowMs = Date.now();
    const remainingMs = Math.max(0, Math.floor(this.auctionEndMs - nowMs));
    const boundedTimeoutMs = Math.max(1, Math.floor(attemptTimeoutMs));
    const headers: Record<string, string> = {
      [HEADER_CONSENSUS_VERSION]: this.params.fork,
      [HEADER_REQUEST_AUTH]: this.authHeaderBase64,
      [HEADER_DATE_MILLISECONDS]: String(nowMs),
      [HEADER_TIMEOUT_MS]: String(remainingMs),
    };
    if (this.params.userAgent) {
      headers["User-Agent"] = this.params.userAgent;
    }

    return new Promise<ConnectResult>((resolve) => {
      let settled = false;
      let upgradedSocket: Socket | null = null;

      const ws = new WebSocket(this.params.wsUrl, {
        headers,
        maxPayload: this.params.maxMessageSize,
        handshakeTimeout: boundedTimeoutMs,
        perMessageDeflate: false,
        followRedirects: false,
      });
      this.ws = ws;

      // Absolute deadline timer: ws's `handshakeTimeout` is only an inactivity timer on the socket,
      // so a slow-loris server dripping handshake bytes would otherwise defeat it.
      const absoluteTimer = setTimeout(() => {
        ws.terminate();
        finish({ok: false, aborted: false, outcome: "timeout", retry: true});
      }, boundedTimeoutMs);
      absoluteTimer.unref();

      const finish = (result: ConnectResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(absoluteTimer);
        signal.removeEventListener("abort", onAbort);
        ws.off("upgrade", onUpgrade);
        ws.off("open", onOpen);
        ws.off("unexpected-response", onUnexpectedResponse);
        ws.off("error", onError);
        ws.off("close", onClose);
        if (!result.ok) {
          // Keep a no-op error listener so late errors after terminate never become uncaught
          ws.on("error", noop);
          if (this.ws === ws) {
            this.ws = null;
          }
        }
        resolve(result);
      };

      const onAbort = (): void => {
        ws.terminate();
        finish({ok: false, aborted: true});
      };

      const onUpgrade = (res: IncomingMessage): void => {
        upgradedSocket = res.socket;
        upgradedSocket.setNoDelay(true);
      };

      const onOpen = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(absoluteTimer);
        signal.removeEventListener("abort", onAbort);
        ws.off("upgrade", onUpgrade);
        ws.off("open", onOpen);
        ws.off("unexpected-response", onUnexpectedResponse);
        ws.off("error", onError);
        ws.off("close", onClose);

        // Attach frame listeners synchronously inside `open` so a bid arriving in the same TCP
        // packet as the 101 response is never dropped before the connect promise resumes.
        this.metrics?.builderApi.bidStreamHandshakes.inc({outcome: "accepted"});
        this.status = StreamStatus.Connected;
        this.ws = ws;
        this.metrics?.builderApi.bidStreamsActive.inc();
        const readPromise = this.readFrames(ws, upgradedSocket).finally(() => {
          this.metrics?.builderApi.bidStreamsActive.dec();
          if (this.ws === ws) {
            this.ws = null;
          }
        });
        resolve({ok: true, readPromise});
      };

      const onUnexpectedResponse = (req: ClientRequest, res: IncomingMessage): void => {
        const statusCode = res.statusCode ?? 0;
        readBoundedReason(res, req, (reason) => {
          finish(classifyHandshakeRejection(statusCode, reason, this.url, this.slot, this.logger));
        });
      };

      const onError = (err: Error & {code?: string}): void => {
        if (signal.aborted) {
          finish({ok: false, aborted: true});
          return;
        }
        if (err.message.includes("Opening handshake has timed out")) {
          finish({ok: false, aborted: false, outcome: "timeout", retry: true});
          return;
        }
        const retry = err.code === undefined || !NON_RETRYABLE_DNS_CODES.has(err.code);
        this.logger?.debug(
          retry ? "Builder bid stream connection failed; retrying" : "Builder bid stream DNS lookup failed",
          {slot: this.slot, builder: toPrintableUrl(this.url), code: err.code},
          err
        );
        finish({
          ok: false,
          aborted: false,
          outcome: "connect_error",
          retry,
          refusedStatus: retry ? undefined : StreamStatus.RefusedForProposal,
        });
      };

      const onClose = (): void => {
        if (signal.aborted) {
          finish({ok: false, aborted: true});
          return;
        }
        finish({ok: false, aborted: false, outcome: "connect_error", retry: true});
      };

      signal.addEventListener("abort", onAbort, {once: true});
      ws.on("upgrade", onUpgrade);
      ws.once("open", onOpen);
      ws.once("unexpected-response", onUnexpectedResponse);
      ws.once("error", onError);
      ws.once("close", onClose);
    });
  }

  private readFrames(ws: WebSocket, socket: Socket | null): Promise<StreamEndReason> {
    const {signal} = this.abortController;
    return new Promise<StreamEndReason>((resolve) => {
      let settled = false;
      let receivedMessages = 0;

      const finish = (reason: StreamEndReason): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(graceTimer);
        signal.removeEventListener("abort", onAbort);
        socket?.off("data", onSocketData);
        ws.off("message", onMessage);
        ws.off("ping", onControlMessage);
        ws.off("pong", onControlMessage);
        ws.off("error", onError);
        ws.off("close", onClose);
        // Keep a no-op error listener while the close handshake completes
        ws.on("error", noop);
        resolve(reason);
      };

      const checkMessageLimit = (): boolean => {
        receivedMessages += 1;
        if (receivedMessages >= this.params.maxMessagesPerStream) {
          this.logger?.warn("Closing builder bid stream after too many messages", {
            slot: this.slot,
            builder: toPrintableUrl(this.url),
          });
          closeGracefully(ws, WS_CLOSE_POLICY_VIOLATION, "too many messages");
          finish("too_many_messages");
          return true;
        }
        return false;
      };

      const onSocketData = (): void => {
        if (socket !== null && socket.bytesRead > this.params.maxBytesPerStream) {
          this.logger?.warn("Builder bid stream exceeded its byte limit", {
            slot: this.slot,
            builder: toPrintableUrl(this.url),
          });
          ws.terminate();
          finish("byte_limit");
        }
      };

      const onMessage = (data: RawData, isBinary: boolean): void => {
        if (!isBinary) {
          this.metrics?.builderApi.bidStreamFrames.inc({outcome: "text"});
        } else {
          const parsed = this.parseBidFrame(rawDataToUint8Array(data));
          if (parsed.ok) {
            const receivedAtMs = Date.now();
            this.latest = {
              signedBid: parsed.signedBid,
              receivedMs: this.clock.msFromSlot(this.slot, receivedAtMs),
              receivedAtMs,
            };
            this.metrics?.builderApi.bidStreamFrames.inc({outcome: "valid"});
          } else {
            this.metrics?.builderApi.bidStreamFrames.inc({outcome: parsed.outcome});
          }
        }
        checkMessageLimit();
      };

      const onControlMessage = (): void => {
        checkMessageLimit();
      };

      const onError = (err: Error & {code?: string}): void => {
        // Terminate immediately so ws cannot linger in CLOSING draining unchecked socket bytes for 30s
        ws.terminate();
        if (err.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") {
          this.metrics?.builderApi.bidStreamFrames.inc({outcome: "oversized"});
          finish("oversized_message");
          return;
        }
        this.logger?.debug("Builder bid stream read failed", {slot: this.slot, builder: toPrintableUrl(this.url)}, err);
        finish("read_error");
      };

      const onClose = (code: number): void => {
        closeGracefully(ws);
        if (code === WS_CLOSE_NORMAL || code === WS_CLOSE_NO_STATUS) {
          finish("builder_close");
          return;
        }
        this.logger?.debug("Builder bid stream closed abnormally", {
          slot: this.slot,
          builder: toPrintableUrl(this.url),
          code,
        });
        finish("read_error");
      };

      const onAbort = (): void => {
        closeGracefully(ws);
        finish("closed_by_production_or_new_parent");
      };

      const graceMs = Math.max(0, this.auctionEndMs + this.params.readGraceMs - Date.now());
      const graceTimer = setTimeout(() => {
        closeGracefully(ws);
        finish("auction_end");
      }, graceMs);
      graceTimer.unref();

      if (signal.aborted) {
        onAbort();
        return;
      }

      if (socket !== null && socket.bytesRead > this.params.maxBytesPerStream) {
        onSocketData();
        return;
      }

      signal.addEventListener("abort", onAbort, {once: true});
      socket?.on("data", onSocketData);
      ws.on("message", onMessage);
      ws.on("ping", onControlMessage);
      ws.on("pong", onControlMessage);
      ws.on("error", onError);
      ws.once("close", onClose);
    });
  }

  private parseBidFrame(
    bytes: Uint8Array
  ): {ok: true; signedBid: gloas.SignedExecutionPayloadBid} | {ok: false; outcome: BidStreamFrameOutcome} {
    if (bytes.length < FRAME_PREFIX_LEN) {
      return {ok: false, outcome: "too_short"};
    }
    if (bytes[0] !== BID_MESSAGE_TYPE) {
      return {ok: false, outcome: "unknown_type"};
    }
    if (bytes[1] !== this.params.expectedForkByte) {
      return {ok: false, outcome: "wrong_fork"};
    }

    let signedBid: gloas.SignedExecutionPayloadBid;
    try {
      const bidType = sszTypesFor(this.params.fork, "SignedExecutionPayloadBid");
      signedBid = bidType.deserialize(bytes.subarray(FRAME_PREFIX_LEN));
    } catch {
      return {ok: false, outcome: "decode_failed"};
    }

    const {slot, parentBlockHash, parentBlockRoot, blockHash, blobKzgCommitments} = signedBid.message;
    if (
      slot !== this.slot ||
      !byteArrayEquals(parentBlockHash, this.parentHash) ||
      !byteArrayEquals(parentBlockRoot, this.parentRoot)
    ) {
      return {ok: false, outcome: "context_mismatch"};
    }

    if (byteArrayEquals(blockHash, parentBlockHash) || blobKzgCommitments.length > this.params.maxBlobsPerBlock) {
      return {ok: false, outcome: "invalid_bid"};
    }

    return {ok: true, signedBid};
  }
}

function classifyHandshakeRejection(
  statusCode: number,
  reason: string,
  url: string,
  slot: Slot,
  logger?: Logger
): Extract<ConnectResult, {ok: false; aborted: false}> {
  if (statusCode >= 200 && statusCode <= 299) {
    return {
      ok: false,
      aborted: false,
      outcome: "no_stream",
      retry: false,
      refusedStatus: StreamStatus.RefusedForProposal,
      statusCode,
    };
  }
  if (statusCode === 400) {
    return {
      ok: false,
      aborted: false,
      outcome: "bad_request",
      retry: false,
      refusedStatus: StreamStatus.RefusedForParent,
      statusCode,
      reason,
    };
  }
  if (statusCode === 404 || statusCode === 405) {
    return {
      ok: false,
      aborted: false,
      outcome: "unsupported",
      retry: false,
      refusedStatus: StreamStatus.RefusedForProposal,
      statusCode,
      reason,
    };
  }
  // Retry only transient server errors and rate-limit/timeout responses; 3xx and other 4xx (401, 403, 431) are terminal
  if (statusCode === 408 || statusCode === 429 || statusCode >= 500 || statusCode === 0) {
    logger?.debug("Builder bid stream unavailable; retrying", {
      slot,
      builder: toPrintableUrl(url),
      status: statusCode,
    });
    return {ok: false, aborted: false, outcome: "unavailable", retry: true, statusCode};
  }
  return {
    ok: false,
    aborted: false,
    outcome: "refused",
    retry: false,
    refusedStatus: StreamStatus.RefusedForProposal,
    statusCode,
    reason,
  };
}

function readBoundedReason(res: IncomingMessage, req: ClientRequest, onDone: (reason: string) => void): void {
  let done = false;
  let total = 0;
  const chunks: Buffer[] = [];

  const finish = (): void => {
    if (done) {
      return;
    }
    done = true;
    clearTimeout(timer);
    res.off("data", onData);
    res.off("end", finish);
    res.off("error", finish);
    res.destroy();
    req.destroy();
    onDone(Buffer.concat(chunks, total).toString("utf8"));
  };

  const onData = (chunk: Buffer): void => {
    const take = Math.min(chunk.length, MAX_LOGGED_REASON_BYTES - total);
    if (take > 0) {
      chunks.push(chunk.subarray(0, take));
      total += take;
    }
    if (total >= MAX_LOGGED_REASON_BYTES) {
      finish();
    }
  };

  const timer = setTimeout(finish, REJECTION_BODY_TIMEOUT_MS);
  timer.unref();
  res.on("data", onData);
  res.once("end", finish);
  res.once("error", finish);
}

function closeGracefully(ws: WebSocket, code?: number, reason?: string): void {
  if (ws.readyState === WebSocket.CLOSED) {
    return;
  }
  if (ws.readyState === WebSocket.CONNECTING) {
    ws.terminate();
    return;
  }
  if (ws.readyState === WebSocket.OPEN) {
    try {
      if (code !== undefined) {
        ws.close(code, reason);
      } else {
        ws.close();
      }
    } catch {
      ws.terminate();
      return;
    }
  }
  // Bound both OPEN (just closed) and already-CLOSING sockets so ws's 30s close timer cannot linger
  const timer = setTimeout(() => {
    if (ws.readyState !== WebSocket.CLOSED) {
      ws.terminate();
    }
  }, CLOSE_TIMEOUT_MS);
  timer.unref();
  ws.once("close", () => clearTimeout(timer));
}

function sleepUnref(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new ErrorAborted());
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new ErrorAborted());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal.addEventListener("abort", onAbort, {once: true});
  });
}

function rawDataToUint8Array(data: RawData): Uint8Array {
  if (Buffer.isBuffer(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data)) {
    const buf = Buffer.concat(data);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  return new Uint8Array(data);
}

function authEquals(a: gloas.SignedBuilderRequestAuth, b: gloas.SignedBuilderRequestAuth): boolean {
  return (
    a.message.slot === b.message.slot &&
    byteArrayEquals(a.message.data, b.message.data) &&
    byteArrayEquals(a.signature, b.signature)
  );
}

function noop(): void {}
