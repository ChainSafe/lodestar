import {generateKeyPair} from "@libp2p/crypto/keys";
import tmp from "tmp";
import {afterEach, describe, expect, it, vi} from "vitest";
import {ChainConfig} from "@lodestar/config";
import {chainConfig} from "@lodestar/config/default";
import {LogLevel, testLogger} from "@lodestar/logger/test-utils";
import {fulu} from "@lodestar/types";
import {CustodyUpdate} from "../../../src/db/repositories/custodyUpdate.js";
import {BeaconNode} from "../../../src/node/nodejs.js";
import {getDevBeaconNode} from "../../utils/node/beacon.js";

describe("custody update slot", () => {
  vi.setConfig({testTimeout: 120_000});

  const params: Partial<ChainConfig> = {
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 0,
    ELECTRA_FORK_EPOCH: 0,
    FULU_FORK_EPOCH: 0,
  };

  let bn: BeaconNode | undefined;
  afterEach(async () => {
    await bn?.close();
  });

  it("advertises data columns from genesis after restarting a supernode first started before genesis", async () => {
    const dbDir = tmp.dirSync({unsafeCleanup: true});
    const privateKey = await generateKeyPair("secp256k1");
    const genesisTime = Math.floor(Date.now() / 1000) + (100 * chainConfig.SLOT_DURATION_MS) / 1000;
    const startSupernode = (): Promise<BeaconNode> =>
      getDevBeaconNode({
        params,
        options: {
          db: {name: dbDir.name},
          api: {rest: {enabled: false}},
          chain: {blsVerifyAllMainThread: true, initialCustodyGroupCount: chainConfig.NUMBER_OF_CUSTODY_GROUPS},
        },
        genesisTime,
        privateKey,
        logger: testLogger("Supernode", {level: LogLevel.info}),
      });

    bn = await startSupernode();
    const custodyUpdate = (await bn.db.custodyUpdate.get()) as CustodyUpdate;
    expect(custodyUpdate).toMatchObject({custodyGroupCount: chainConfig.NUMBER_OF_CUSTODY_GROUPS, slot: 0});

    // Earlier versions stored the negative clock slot
    await bn.db.custodyUpdate.set({...custodyUpdate, slot: -4});
    await bn.close();

    bn = await startSupernode();
    expect((bn.chain.getStatus() as fulu.Status).earliestAvailableSlot).toBe(0);
  });
});
