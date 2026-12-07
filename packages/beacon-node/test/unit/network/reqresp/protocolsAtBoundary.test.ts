import {describe, expect, it} from "vitest";
import {ForkBoundary, createBeaconConfig} from "@lodestar/config";
import {config as chainConfig} from "@lodestar/config/default";
import {testLogger} from "@lodestar/logger/test-utils";
import {ForkName, ZERO_HASH} from "@lodestar/params";
import {ReqRespBeaconNode, ReqRespBeaconNodeModules} from "../../../../src/network/reqresp/ReqRespBeaconNode.js";
import {ProtocolNoHandler} from "../../../../src/network/reqresp/types.js";

describe("network / reqresp / protocols at boundary", () => {
  const config = createBeaconConfig(
    {
      ...chainConfig,
      ALTAIR_FORK_EPOCH: 1,
      BELLATRIX_FORK_EPOCH: 2,
      CAPELLA_FORK_EPOCH: 3,
      DENEB_FORK_EPOCH: 4,
      ELECTRA_FORK_EPOCH: 5,
      FULU_FORK_EPOCH: 6,
      GLOAS_FORK_EPOCH: 7,
      PQ_FORK_EPOCH: 8,
    },
    ZERO_HASH
  );
  // Listing the protocols of a fork reads only the config and the handler lookup
  const reqresp = new ReqRespBeaconNode({
    config,
    logger: testLogger(),
    metrics: null,
    getHandler: () => async function* () {},
  } as unknown as ReqRespBeaconNodeModules);
  const methodsAt = (boundary: ForkBoundary): string[] =>
    (reqresp as unknown as {getProtocolsAtBoundary(b: ForkBoundary): [ProtocolNoHandler][]})
      .getProtocolsAtBoundary(boundary)
      .map(([protocol]) => protocol.method);
  const lightClientMethods = [
    "light_client_bootstrap",
    "light_client_updates_by_range",
    "light_client_finality_update",
    "light_client_optimistic_update",
  ];

  it("registers no light client method at pq", () => {
    const methods = methodsAt({fork: ForkName.pq, epoch: 8});
    for (const method of lightClientMethods) {
      expect(methods, `pq still registers ${method}`).not.toContain(method);
    }
  });

  it("registers the light client methods at gloas", () => {
    const methods = methodsAt({fork: ForkName.gloas, epoch: 7});
    for (const method of lightClientMethods) {
      expect(methods, `gloas no longer registers ${method}`).toContain(method);
    }
  });
});
