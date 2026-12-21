import {describe, expect, it, vi} from "vitest";
import {createChainForkConfig} from "@lodestar/config";
import {chainConfig} from "@lodestar/config/default";
import {LogLevel} from "@lodestar/utils";
import {getTelemetryFromArgs} from "../../../../src/cmds/validator/handler.js";
import {testLogger} from "../../../utils.js";

describe("cmds / validator / telemetry args", () => {
  const izarConfig = createChainForkConfig({...chainConfig, IZAR_FORK_EPOCH: 10});
  const env = {OTEL_RESOURCE_ATTRIBUTES: "eth.node.id=node-1"};

  it("exports the orbit duty events as the validator client of its node", () => {
    expect(
      getTelemetryFromArgs(
        {telemetryEvents: "orbit,orbit", telemetryDeploymentRef: "orb-devnet-1/nodes.json", metrics: true},
        izarConfig,
        testLogger(),
        env
      )
    ).toEqual({
      otlpEnv: expect.objectContaining({nodeId: "node-1", serviceName: "lodestar-vc"}),
      deploymentRef: "orb-devnet-1/nodes.json",
    });
    expect(
      getTelemetryFromArgs({telemetryEvents: "orbit", metrics: true}, izarConfig, testLogger(), env)
    ).toMatchObject({
      deploymentRef: "unknown",
    });
    expect(getTelemetryFromArgs({}, izarConfig, testLogger(), env)).toBeNull();
  });

  it.each(["cl", "cl-attestation", "cl,orbit", "pq", "", "ORBIT", "orbit,", "*"])(
    "rejects the selectors '%s' it does not serve",
    (telemetryEvents) => {
      expect(() => getTelemetryFromArgs({telemetryEvents, metrics: true}, izarConfig, testLogger(), env)).toThrow(
        "Unknown telemetry event family"
      );
    }
  );

  it.each<[string, Parameters<typeof getTelemetryFromArgs>[0], NodeJS.ProcessEnv, string]>([
    ["events without metrics", {telemetryEvents: "orbit"}, env, "--telemetry-events needs --metrics"],
    ["a repeated flag", {telemetryEvents: ["orbit", "orbit"] as unknown as string, metrics: true}, env, "given once"],
    ["a deployment ref without events", {telemetryDeploymentRef: "a", metrics: true}, env, "needs --telemetry-events"],
    ["an empty deployment ref", {telemetryEvents: "orbit", telemetryDeploymentRef: "", metrics: true}, env, "1 to 256"],
    ["a node without its id", {telemetryEvents: "orbit", metrics: true}, {}, "eth.node.id"],
  ])("rejects %s", (_, args, processEnv, message) => {
    expect(() => getTelemetryFromArgs(args, izarConfig, testLogger(), processEnv)).toThrow(message);
  });

  it("ignores orbit on a network without an Izar fork", () => {
    const logger = testLogger();
    const warn = vi.spyOn(logger, LogLevel.warn);
    expect(
      getTelemetryFromArgs({telemetryEvents: "orbit", metrics: true}, createChainForkConfig(chainConfig), logger, env)
    ).toBeNull();
    expect(warn).toHaveBeenCalledWith("Ignoring telemetry event family orbit, the network schedules no Izar fork", {
      selector: "orbit",
    });
  });
});
