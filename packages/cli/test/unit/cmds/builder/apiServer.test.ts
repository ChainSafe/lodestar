import {afterEach, describe, expect, it, vi} from "vitest";
import {ApiError} from "@lodestar/api/server";
import {BuilderApi} from "@lodestar/builder";
import {config} from "@lodestar/config/default";
import {ssz} from "@lodestar/types";
import {LogLevel, toHex} from "@lodestar/utils";
import {BuilderRestApiServer, getDeferredBuilderApi} from "../../../../src/cmds/builder/apiServer.js";
import {testLogger} from "../../../utils.js";

class TestBuilderRestApiServer extends BuilderRestApiServer {
  inject: BuilderRestApiServer["server"]["inject"] = (...args: Parameters<BuilderRestApiServer["server"]["inject"]>) =>
    this.server.inject(...args);

  get httpServer(): BuilderRestApiServer["server"]["server"] {
    return this.server.server;
  }
}

describe("cmds / builder / api server", () => {
  let server: TestBuilderRestApiServer | undefined;

  afterEach(async () => {
    await server?.close();
  });

  function getServer(
    api: Partial<BuilderApi> = {},
    {
      logger = testLogger(),
      isInitialized = () => true,
    }: {logger?: ReturnType<typeof testLogger>; isInitialized?: () => boolean} = {}
  ): TestBuilderRestApiServer {
    server = new TestBuilderRestApiServer(
      {},
      {
        config,
        logger,
        isInitialized,
        metrics: null,
        api: {
          status: vi.fn(),
          getExecutionPayloadBid: vi.fn(),
          submitSignedBeaconBlock: vi.fn(),
          submitBuilderPreferences: vi.fn(),
          ...api,
        },
      }
    );
    return server;
  }

  it("serves the builder status", async () => {
    const res = await getServer().inject({method: "GET", url: "/eth/v1/builder/status"});

    expect(res.statusCode).toBe(200);
  });

  it("does not serve routes of earlier forks", async () => {
    const res = await getServer().inject({method: "POST", url: "/eth/v1/builder/validators", payload: []});

    expect(res.statusCode).toBe(404);
  });

  it("logs a bid request with the details of the caller", async () => {
    const logger = testLogger();
    const info = vi.spyOn(logger, LogLevel.info);
    const proposer = toHex(Buffer.alloc(48, 1));
    const root = toHex(Buffer.alloc(32, 2));
    server = new TestBuilderRestApiServer(
      {},
      {
        config,
        logger,
        isInitialized: () => true,
        metrics: null,
        api: {
          status: vi.fn(),
          getExecutionPayloadBid: vi.fn().mockResolvedValue({data: undefined, meta: {version: "gloas"}, status: 204}),
          submitSignedBeaconBlock: vi.fn(),
          submitBuilderPreferences: vi.fn(),
        },
      }
    );

    const res = await server.inject({
      method: "POST",
      url: `/eth/v1/builder/execution_payload_bid/5/${root}/${root}/${proposer}`,
      headers: {
        "Eth-Consensus-Version": "gloas",
        "Date-Milliseconds": String(Date.now() - 40),
        "X-Timeout-Ms": "500",
        "User-Agent": "Lodestar/v1.0.0",
        "X-Forwarded-For": "203.0.113.7, 10.0.0.1",
      },
      payload: ssz.gloas.SignedBuilderRequestAuth.toJson(ssz.gloas.SignedBuilderRequestAuth.defaultValue()) as object,
    });

    expect(res.statusCode).toBe(204);
    expect(info).toHaveBeenCalledWith(
      "Builder API request",
      expect.objectContaining({
        operationId: "getExecutionPayloadBid",
        status: 204,
        slot: 5,
        proposer,
        userAgent: "Lodestar/v1.0.0",
        ip: "203.0.113.7",
        timeoutMs: "500",
      })
    );
    const context = info.mock.calls.find(([message]) => message === "Builder API request")?.[1] as Record<
      string,
      unknown
    >;
    expect(context.transitMs).toBeGreaterThanOrEqual(40);
  });

  it("does not log a path param that is not valid", async () => {
    const logger = testLogger();
    const info = vi.spyOn(logger, LogLevel.info);
    const root = toHex(Buffer.alloc(32, 2));
    server = new TestBuilderRestApiServer(
      {},
      {
        config,
        logger,
        isInitialized: () => true,
        metrics: null,
        api: {
          status: vi.fn(),
          getExecutionPayloadBid: vi.fn(),
          submitSignedBeaconBlock: vi.fn(),
          submitBuilderPreferences: vi.fn(),
        },
      }
    );

    const res = await server.inject({
      method: "POST",
      url: `/eth/v1/builder/execution_payload_bid/not-a-slot/${root}/${root}/not-a-pubkey`,
      headers: {"Eth-Consensus-Version": "gloas"},
      payload: ssz.gloas.SignedBuilderRequestAuth.toJson(ssz.gloas.SignedBuilderRequestAuth.defaultValue()) as object,
    });

    expect(res.statusCode).toBe(400);
    const context = info.mock.calls.find(([message]) => message === "Builder API request")?.[1] as Record<
      string,
      unknown
    >;
    expect(context.operationId).toBe("getExecutionPayloadBid");
    expect(context.slot).toBeUndefined();
    expect(context.proposer).toBeUndefined();
  });

  it("limits the time to send a request", () => {
    const {requestTimeout, headersTimeout} = getServer().httpServer;

    expect(requestTimeout).toBe(10_000);
    expect(headersTimeout).toBe(10_000);
  });

  it("returns the status code of a rejected request", async () => {
    const submitBuilderPreferences = vi.fn().mockRejectedValue(new ApiError(401, "signature verification failed"));

    const res = await getServer({submitBuilderPreferences}).inject({
      method: "POST",
      url: `/eth/v1/builder/builder_preferences/${toHex(Buffer.alloc(48, 1))}`,
      headers: {"Eth-Consensus-Version": "gloas"},
      payload: ssz.gloas.BuilderPreferencesRequest.toJson(ssz.gloas.BuilderPreferencesRequest.defaultValue()) as object,
    });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({code: 401, message: "signature verification failed"});
    expect(submitBuilderPreferences).toHaveBeenCalledOnce();
  });

  describe("before the builder is initialized", () => {
    const preferencesRequest = {
      method: "POST",
      url: `/eth/v1/builder/builder_preferences/${toHex(Buffer.alloc(48, 1))}`,
      headers: {"Eth-Consensus-Version": "gloas"},
      payload: ssz.gloas.BuilderPreferencesRequest.toJson(ssz.gloas.BuilderPreferencesRequest.defaultValue()) as object,
    } as const;

    it("serves the status and answers other requests with 503", async () => {
      const deferred = getServer(getDeferredBuilderApi(() => null));

      expect((await deferred.inject({method: "GET", url: "/eth/v1/builder/status"})).statusCode).toBe(200);

      const res = await deferred.inject(preferencesRequest);
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({code: 503, message: "Builder is not initialized yet"});
    });

    it("answers requests without a warning", async () => {
      const logger = testLogger();
      const warn = vi.spyOn(logger, LogLevel.warn);
      const info = vi.spyOn(logger, LogLevel.info);
      const debug = vi.spyOn(logger, LogLevel.debug);
      const api = getDeferredBuilderApi(() => null);
      const submitBuilderPreferences = vi.spyOn(api, "submitBuilderPreferences");
      const deferred = getServer(api, {logger, isInitialized: () => false});

      expect((await deferred.inject({method: "GET", url: "/eth/v1/builder/status"})).statusCode).toBe(200);

      const res = await deferred.inject(preferencesRequest);
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({code: 503, message: "Builder is not initialized yet"});
      expect(submitBuilderPreferences).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(debug).toHaveBeenCalledWith(expect.stringMatching(/^Req \S+ submitBuilderPreferences failed$/), {
        reason: "Builder is not initialized yet",
      });

      // A bid request is still logged with the details of the caller
      const root = toHex(Buffer.alloc(32, 1));
      const bid = await deferred.inject({
        method: "POST",
        url: `/eth/v1/builder/execution_payload_bid/1/${root}/${root}/${toHex(Buffer.alloc(48, 1))}`,
        headers: {"Eth-Consensus-Version": "gloas"},
        payload: ssz.gloas.SignedBuilderRequestAuth.toJson(ssz.gloas.SignedBuilderRequestAuth.defaultValue()) as object,
      });
      expect(bid.statusCode).toBe(503);
      expect(warn).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledWith("Builder API request", expect.objectContaining({status: 503, slot: 1}));
    });

    it("serves requests once the builder is initialized", async () => {
      let builderApi: BuilderApi | null = null;
      const deferred = getServer(getDeferredBuilderApi(() => builderApi));
      expect((await deferred.inject(preferencesRequest)).statusCode).toBe(503);

      const submitBuilderPreferences = vi.fn().mockResolvedValue({status: 202});
      builderApi = {
        status: vi.fn(),
        getExecutionPayloadBid: vi.fn(),
        submitSignedBeaconBlock: vi.fn(),
        submitBuilderPreferences,
      };

      expect((await deferred.inject(preferencesRequest)).statusCode).toBe(202);
      expect(submitBuilderPreferences).toHaveBeenCalledOnce();
    });
  });
});
