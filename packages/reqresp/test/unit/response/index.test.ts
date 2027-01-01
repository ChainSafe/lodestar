import {PeerId} from "@libp2p/interface";
import {Uint8ArrayList} from "uint8arraylist";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {config} from "@lodestar/config/default";
import {getEmptyLogger} from "@lodestar/logger/empty";
import {LodestarError, TimeoutError, fromHex} from "@lodestar/utils";
import {Protocol, RespStatus} from "../../../src/index.js";
import {MAX_RATE_LIMIT_DELAY_MS, ReqRespRateLimiter} from "../../../src/rate_limiter/ReqRespRateLimiter.js";
import {handleRequest} from "../../../src/response/index.js";
import {STREAM_DRAIN_TIMEOUT_MS} from "../../../src/utils/stream.js";
import {sszSnappyPing} from "../../fixtures/messages.js";
import {pingProtocol} from "../../fixtures/protocols.js";
import {expectRejectedWithLodestarError} from "../../utils/errors.js";
import {expectEqualByteChunks} from "../../utils/index.js";
import {SlowReaderStream, createMockStream} from "../../utils/mockStream.js";
import {getValidPeerId} from "../../utils/peer.js";

const testCases: {
  id: string;
  protocol: Protocol;
  requestChunks: Uint8Array[];
  expectedResponseChunks: Uint8Array[];
  expectedError?: LodestarError<any>;
}[] = [
  {
    id: "Yield two chunks, then throw",
    protocol: pingProtocol(async function* () {
      const payload = sszSnappyPing.binaryPayload;
      const epoch = config.forks[payload.fork].epoch;
      const boundary = config.getForkBoundaryAtEpoch(epoch);
      yield {...payload, boundary};
      yield {...payload, boundary};
      throw new LodestarError({code: "TEST_ERROR"});
    }),
    requestChunks: sszSnappyPing.chunks, // Request Ping: BigInt(1)
    expectedError: new LodestarError({code: "TEST_ERROR"}),
    expectedResponseChunks: [
      // Chunk 0 - success, Ping, BigInt(1)
      Buffer.from([RespStatus.SUCCESS]),
      ...sszSnappyPing.chunks.map((c) => c.subarray()),
      // Chunk 1 - success, Ping, BigInt(1)
      Buffer.from([RespStatus.SUCCESS]),
      ...sszSnappyPing.chunks.map((c) => c.subarray()),
      // Chunk 2 - error, with errorMessage
      Buffer.from([RespStatus.SERVER_ERROR]),
      Buffer.from(fromHex("0x0a")),
      Buffer.from(fromHex("0xff060000734e61507059010e000049b97aaf544553545f4552524f52")),
    ],
  },
];

describe("response / handleRequest", () => {
  const logger = getEmptyLogger();
  let controller: AbortController;
  let peerId: PeerId;

  beforeEach(() => {
    controller = new AbortController();
    peerId = getValidPeerId();
  });

  afterEach(() => controller.abort());

  it.each(testCases)("$id", async ({requestChunks, protocol, expectedResponseChunks, expectedError}) => {
    const {stream, sentChunks} = await createMockStream({
      source: (async function* (): AsyncIterable<Uint8Array> {
        for (const chunk of requestChunks) {
          yield chunk;
        }
      })(),
    });
    const rateLimiter = new ReqRespRateLimiter({rateLimitMultiplier: 0});

    const resultPromise = handleRequest({
      logger,
      metrics: null,
      protocol,
      protocolID: protocol.method,
      stream,
      peerId,
      signal: controller.signal,
      rateLimiter,
    });

    // Make sure the test error-ed with expected error, otherwise it's hard to debug with responseChunks
    if (expectedError) {
      await expectRejectedWithLodestarError(resultPromise, expectedError);
    } else {
      await expect(resultPromise).resolves.toBeUndefined();
    }

    // Allow stream message events to be delivered before asserting on captured chunks
    await new Promise((resolve) => setTimeout(resolve, 0));

    expectEqualByteChunks(sentChunks, expectedResponseChunks, "Wrong response chunks");
  });

  describe("peer stops reading", () => {
    const payload = sszSnappyPing.binaryPayload;
    const boundary = config.getForkBoundaryAtEpoch(config.forks[payload.fork].epoch);
    let outcome: unknown;

    function startHandleRequest(stream: SlowReaderStream, protocol: Protocol): void {
      stream.onData(new Uint8ArrayList(...sszSnappyPing.chunks));
      stream.onRemoteCloseWrite();
      outcome = "pending";
      handleRequest({
        logger,
        metrics: null,
        protocol,
        protocolID: protocol.method,
        stream,
        peerId,
        signal: controller.signal,
        rateLimiter: new ReqRespRateLimiter({rateLimitMultiplier: 0}),
      }).then(
        () => {
          outcome = "resolved";
        },
        (e: unknown) => {
          outcome = e;
        }
      );
    }

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("times out and aborts when a large response cannot be written", async () => {
      const stream = new SlowReaderStream();
      startHandleRequest(
        stream,
        pingProtocol(async function* () {
          // yield far more than the write-buffer high-water mark so sendChunks parks on the stalled peer
          for (let i = 0; i < 40_000; i++) {
            yield {...payload, boundary};
          }
        })
      );

      await vi.advanceTimersByTimeAsync(STREAM_DRAIN_TIMEOUT_MS - 1);
      expect(outcome).toBe("pending");

      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toBeInstanceOf(TimeoutError);
      expect(stream.status).toBe("aborted");
    });

    it("aborts the response stream when the peer never reads a small response", async () => {
      const stream = new SlowReaderStream();
      startHandleRequest(
        stream,
        pingProtocol(async function* () {
          yield {...payload, boundary};
        })
      );

      await vi.advanceTimersByTimeAsync(STREAM_DRAIN_TIMEOUT_MS - 1);
      expect(outcome).toBe("pending");

      await vi.advanceTimersByTimeAsync(1);
      // the small response is written but close() cannot drain, so handleRequest aborts and resolves
      expect(outcome).toBe("resolved");
      expect(stream.status).toBe("aborted");
    });
  });

  describe("rate limit", () => {
    const payload = sszSnappyPing.binaryPayload;
    const boundary = config.getForkBoundaryAtEpoch(config.forks[payload.fork].epoch);
    const quotaTimeMs = MAX_RATE_LIMIT_DELAY_MS / 2;
    const onRateLimit = vi.fn();
    let handlerCalls: number;
    let protocol: Protocol;
    let rateLimiter: ReqRespRateLimiter;

    function sendRequest(): {stream: SlowReaderStream; result: Promise<void>} {
      const stream = new SlowReaderStream();
      stream.drain();
      stream.onData(new Uint8ArrayList(...sszSnappyPing.chunks));
      stream.onRemoteCloseWrite();
      const result = handleRequest({
        logger,
        metrics: null,
        protocol,
        protocolID: protocol.method,
        stream,
        peerId,
        signal: controller.signal,
        rateLimiter,
      });
      // The caller awaits or asserts on the result later, after advancing the timers
      result.catch(() => {});
      return {stream, result};
    }

    beforeEach(() => {
      vi.useFakeTimers();
      onRateLimit.mockClear();
      handlerCalls = 0;
      protocol = pingProtocol(async function* () {
        handlerCalls++;
        yield {...payload, boundary};
      });
      rateLimiter = new ReqRespRateLimiter({onRateLimit});
      rateLimiter.setRateLimits(protocol.method, {byPeer: {quota: 1, quotaTimeMs}});
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("holds a request over quota until capacity is available, then serves it", async () => {
      await sendRequest().result;
      expect(handlerCalls).toBe(1);

      const {stream, result} = sendRequest();
      await vi.advanceTimersByTimeAsync(quotaTimeMs - 1);
      expect(handlerCalls).toBe(1);
      expect(stream.writtenBytes).toBe(0);

      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toBeUndefined();
      expect(handlerCalls).toBe(2);
      expect(stream.writtenBytes).toBeGreaterThan(0);
      expect(onRateLimit).not.toHaveBeenCalled();
    });

    it("does not serve a held request whose stream was reset during the hold", async () => {
      await sendRequest().result;

      const {stream, result} = sendRequest();
      await vi.advanceTimersByTimeAsync(quotaTimeMs - 1);
      stream.onRemoteReset();
      await vi.advanceTimersByTimeAsync(1);

      await expect(result).rejects.toThrow();
      expect(handlerCalls).toBe(1);
      expect(stream.writtenBytes).toBe(0);
    });

    it("refuses a request that cannot be served within the max delay", async () => {
      // One request served now and two held for quotaTimeMs and 2 * quotaTimeMs = MAX_RATE_LIMIT_DELAY_MS
      const held = [sendRequest(), sendRequest(), sendRequest()];
      const refused = sendRequest();

      await expect(refused.result).rejects.toMatchObject({status: RespStatus.RATE_LIMITED});
      expect(onRateLimit).toHaveBeenCalledExactlyOnceWith(peerId, protocol.method);

      await vi.advanceTimersByTimeAsync(MAX_RATE_LIMIT_DELAY_MS);
      await Promise.all(held.map(({result}) => result));
      expect(handlerCalls).toBe(3);
    });
  });
});
