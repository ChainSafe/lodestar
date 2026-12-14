import {describe, expect, it, vi} from "vitest";
import {getClient} from "@lodestar/api/beacon";
import {createBeaconConfig} from "@lodestar/config";
import {chainConfig as chainConfigDef} from "@lodestar/config/default";
import {LogLevel, testLogger} from "@lodestar/logger/test-utils";
import {sleep} from "@lodestar/utils";
import {getDevBeaconNode} from "../../../../../utils/node/beacon.js";
import {getAndInitDevValidators} from "../../../../../utils/node/validator.js";

// Own file: this node's chain config differs from the nodes in endpoints.test.ts, and the native chain is configured
// once per process.
describe("beacon node api / el offline", () => {
  vi.setConfig({testTimeout: 60_000});

  const config = createBeaconConfig(chainConfigDef, Buffer.alloc(32, 0xaa));
  const validatorCount = 8;

  it("should return 'el_offline' as 'true' when EL not available", async () => {
    const portElOffline = 9597;
    const bnElOffline = await getDevBeaconNode({
      params: {
        ...chainConfigDef,
        ALTAIR_FORK_EPOCH: 0,
        BELLATRIX_FORK_EPOCH: 0,
        CAPELLA_FORK_EPOCH: 0,
        DENEB_FORK_EPOCH: 0,
        ELECTRA_FORK_EPOCH: 0,
        FULU_FORK_EPOCH: 0,
      },
      options: {
        sync: {isSingleNode: true},
        network: {allowPublishToZeroPeers: true},
        executionEngine: {mode: "http", urls: ["http://not-available-engine:9999"]},
        api: {
          rest: {
            enabled: true,
            port: portElOffline,
          },
        },
        chain: {blsVerifyAllMainThread: true},
      },
      validatorCount: 5,
      logger: testLogger("Node-EL-Offline", {level: LogLevel.info}),
    });
    const clientElOffline = getClient({baseUrl: `http://127.0.0.1:${portElOffline}`}, {config});
    // To make BN communicate with EL, it needs to produce some blocks and for that need validators
    const {validators} = await getAndInitDevValidators({
      logPrefix: "Offline-BN",
      node: bnElOffline,
      validatorClientCount: 1,
      validatorsPerClient: validatorCount,
      startIndex: 0,
    });

    // Give node sometime to communicate with EL
    await sleep(chainConfigDef.SLOT_DURATION_MS * 2);

    const res = await clientElOffline.node.getSyncingStatus();

    expect(res.value().elOffline).toEqual(true);

    await Promise.all(validators.map((v) => v.close()));
    await bnElOffline.close();
  });
});
