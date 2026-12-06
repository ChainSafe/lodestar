import {PeerId, Stream} from "@libp2p/interface";
import {Logger, TimeoutError, sleep, withTimeout} from "@lodestar/utils";
import {requestDecode} from "../encoders/requestDecode.js";
import {responseEncodeError, responseEncodeSuccess} from "../encoders/responseEncode.js";
import {RespStatus} from "../interface.js";
import {Metrics} from "../metrics.js";
import {ReqRespRateLimiter} from "../rate_limiter/ReqRespRateLimiter.js";
import {Protocol, ReqRespRequest} from "../types.js";
import {STREAM_DRAIN_TIMEOUT_MS, prettyPrintPeerId, sendChunks} from "../utils/index.js";
import {ResponseError} from "./errors.js";

export {ResponseError};

// https://github.com/ethereum/consensus-specs/blob/v1.6.1/specs/phase0/p2p-interface.md#the-reqresp-domain
export const DEFAULT_REQUEST_TIMEOUT = 5 * 1000; // 5 sec

export interface HandleRequestOpts {
  logger: Logger;
  metrics: Metrics | null;
  stream: Stream;
  peerId: PeerId;
  protocol: Protocol;
  protocolID: string;
  rateLimiter: ReqRespRateLimiter;
  signal?: AbortSignal;
  requestId?: number;
  /** Peer client type for logging and metrics: 'prysm' | 'lighthouse' */
  peerClient?: string;
  /** Timeout for reading the incoming request payload */
  requestTimeoutMs?: number;
}

/**
 * Handles a ReqResp request from a peer. Throws on error. Logs each step of the response lifecycle.
 *
 * 1. A duplex `stream` with the peer is already available
 * 2. Read and decode request from peer
 * 3. Delegate to `performRequestHandler()` to perform the request job and expect
 *    to yield zero or more `<response_chunks>`
 * 4a. Encode and write `<response_chunks>` to peer
 * 4b. On error, encode and write an error `<response_chunk>` and stop
 */
export async function handleRequest({
  logger,
  metrics,
  stream,
  peerId,
  protocol,
  protocolID,
  rateLimiter,
  signal,
  requestId = 0,
  peerClient = "unknown",
  requestTimeoutMs,
}: HandleRequestOpts): Promise<void> {
  const REQUEST_TIMEOUT = requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT;

  const logCtx = {
    method: protocol.method,
    version: protocol.version,
    client: peerClient,
    peer: prettyPrintPeerId(peerId),
    requestId,
  };
  metrics?.incomingOpenedStreams.inc({method: protocol.method});

  let responseError: Error | null = null;
  let streamSendError: Error | null = null;

  try {
    // Yields success chunks and error chunks in the same generator
    // This syntax allows to recycle stream to send success and error chunks without returning
    // in case request whose body is a List fails at chunk_i > 0, without breaking out of the for..await..of
    await sendChunks(
      stream,
      (async function* requestHandlerSource() {
        try {
          const requestBody = await withTimeout(
            (timeoutAndParentSignal) => requestDecode(protocol, stream, timeoutAndParentSignal),
            REQUEST_TIMEOUT,
            signal
          ).catch((e: unknown) => {
            if (e instanceof TimeoutError) {
              throw e; // Let outer catch re-type the error as SERVER_ERROR
            }
            throw new ResponseError(RespStatus.INVALID_REQUEST, (e as Error).message);
          });

          logger.debug("Req  received", logCtx);

          // Max count by request for byRange and byRoot
          const requestCount = protocol?.inboundRateLimits?.getRequestCount?.(requestBody) ?? 1;

          // The responder MAY rate-limit by withholding the response until capacity is available, and MUST NOT
          // respond with an error when rate limiting. The error below is the fallback for a request that cannot be
          // served in time for the requester to still be waiting.
          // https://github.com/ethereum/consensus-specs/blob/v1.7.0-beta.5/specs/phase0/p2p-interface.md#responding-side
          const rateLimitDelayMs = rateLimiter.reserve(peerId, protocolID, requestCount);
          if (rateLimitDelayMs === null) {
            throw new ResponseError(RespStatus.RATE_LIMITED, "Rate limited");
          }
          if (rateLimitDelayMs > 0) {
            metrics?.incomingRequestRateLimitDelay.observe({method: protocol.method}, rateLimitDelayMs / 1000);
            logger.debug("Req  delayed by rate limit", {...logCtx, delayMs: rateLimitDelayMs});
            await sleep(rateLimitDelayMs, signal);
          }

          const requestChunk: ReqRespRequest = {
            data: requestBody,
            version: protocol.version,
          };

          yield* responseEncodeSuccess(protocol, protocol.handler(requestChunk, peerId, peerClient));
        } catch (e) {
          const status = e instanceof ResponseError ? e.status : RespStatus.SERVER_ERROR;
          yield* responseEncodeError(protocol, status, (e as Error).message);

          responseError = e as Error;
        }
      })(),
      signal
    );
  } catch (e) {
    streamSendError = e as Error;
    throw e;
  } finally {
    if (streamSendError) {
      stream.abort(streamSendError);
    } else {
      // close() waits for the stream to drain, bound it the same way as sendChunks
      await withTimeout((timeoutSignal) => stream.close({signal: timeoutSignal}), STREAM_DRAIN_TIMEOUT_MS).catch(
        (e) => {
          stream.abort(e as Error);
        }
      );
    }
    metrics?.incomingClosedStreams.inc({method: protocol.method});
  }

  // TODO: It may happen that the response write completes before the request is fully read,
  // so you never see "Resp received request" in the logs and the response ends without
  // sending any chunk, triggering EMPTY_RESPONSE error on the requesting side
  // It has only happened when doing a request too fast upon immediate connection on inbound peer
  // investigate a potential race condition there

  if (responseError !== null) {
    logger.verbose("Resp error", logCtx, responseError);
    throw responseError;
  }
  // NOTE: Only log once per request to verbose, intermediate steps to debug
  logger.verbose("Resp done", logCtx);
}
