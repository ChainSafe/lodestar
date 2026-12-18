import {FastifyInstance} from "fastify";
import {afterAll, beforeAll, describe, expect, it} from "vitest";
import {config} from "@lodestar/config/default";
import {getClient} from "../../../src/keymanager/client.js";
import {Endpoints} from "../../../src/keymanager/routes.js";
import {getRoutes, registerRoutes} from "../../../src/keymanager/server/index.js";
import {runGenericServerTest} from "../../utils/genericServerTest.js";
import {getMockApi, getTestServer} from "../../utils/utils.js";
import {testData} from "./testData.js";

describe("keymanager", () => {
  runGenericServerTest<Endpoints>(config, getClient, getRoutes, testData);

  describe("request validation", () => {
    const pubkey = testData.setGasLimit.args.pubkey;
    const mockApi = getMockApi<Endpoints>(testData);
    let server: FastifyInstance;

    beforeAll(() => {
      server = getTestServer().server;
      registerRoutes(server, config, mockApi);
    });

    afterAll(async () => {
      if (server !== undefined) await server.close();
    });

    it.each([
      ["decimal string", "30000000", 30_000_000],
      ["number", 30_000_000, 30_000_000],
      ["max safe integer", String(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER],
    ])("setGasLimit accepts %s", async (_label, gasLimit, expected) => {
      mockApi.setGasLimit.mockReset();
      mockApi.setGasLimit.mockResolvedValue(undefined);

      const res = await server.inject({
        method: "POST",
        url: `/eth/v1/validator/${pubkey}/gas_limit`,
        headers: {"content-type": "application/json"},
        payload: JSON.stringify({gas_limit: gasLimit}),
      });

      expect(res.statusCode).toBe(200);
      expect(mockApi.setGasLimit).toHaveBeenCalledWith({pubkey, gasLimit: expected}, expect.any(Object));
    });

    it.each([
      ["empty", ""],
      ["zero", "0"],
      ["negative", "-1"],
      ["fractional", "1.5"],
      ["fractional rounding to int", "30000000.000000001"],
      ["trailing .0", "30000000.0"],
      ["scientific notation", "1e7"],
      ["hex", "0x10"],
      ["whitespace", " 30000000 "],
      ["above max safe integer", "9007199254740992"],
      ["fractional rounding to max safe integer", "9007199254740991.4"],
      ["non-integer number", 1.5],
      ["negative number", -1],
      ["zero number", 0],
      ["unsafe number", 9007199254740992],
      ["null", null],
    ])("setGasLimit rejects %s", async (_label, gasLimit) => {
      mockApi.setGasLimit.mockReset();

      const res = await server.inject({
        method: "POST",
        url: `/eth/v1/validator/${pubkey}/gas_limit`,
        headers: {"content-type": "application/json"},
        payload: JSON.stringify({gas_limit: gasLimit}),
      });

      expect(res.statusCode).toBe(400);
      expect(mockApi.setGasLimit).not.toHaveBeenCalled();
    });

    it.each([
      ["zero", "0", 0n],
      ["valid", "100", 100n],
      ["max uint64", "18446744073709551615", 18446744073709551615n],
    ])("setBuilderBoostFactor accepts %s", async (_label, boostFactor, expected) => {
      mockApi.setBuilderBoostFactor.mockReset();
      mockApi.setBuilderBoostFactor.mockResolvedValue(undefined);

      const res = await server.inject({
        method: "POST",
        url: `/eth/v1/validator/${pubkey}/builder_boost_factor`,
        headers: {"content-type": "application/json"},
        payload: JSON.stringify({builder_boost_factor: boostFactor}),
      });

      expect(res.statusCode).toBe(200);
      expect(mockApi.setBuilderBoostFactor).toHaveBeenCalledWith(
        {pubkey, builderBoostFactor: expected},
        expect.any(Object)
      );
    });

    it.each([
      ["empty", ""],
      ["whitespace", " "],
      ["negative", "-1"],
      ["fractional", "1.5"],
      ["hex", "0x10"],
      ["above max uint64", "18446744073709551616"],
      ["boolean", true],
      ["number", 100],
    ])("setBuilderBoostFactor rejects %s", async (_label, boostFactor) => {
      mockApi.setBuilderBoostFactor.mockReset();

      const res = await server.inject({
        method: "POST",
        url: `/eth/v1/validator/${pubkey}/builder_boost_factor`,
        headers: {"content-type": "application/json"},
        payload: JSON.stringify({builder_boost_factor: boostFactor}),
      });

      expect(res.statusCode).toBe(400);
      expect(mockApi.setBuilderBoostFactor).not.toHaveBeenCalled();
    });
  });
});
