import {generateKeyPair} from "@libp2p/crypto/keys";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {testLogger} from "@lodestar/logger/test-utils";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {BeaconStateView, createCachedBeaconState} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {BeaconChain} from "../../../src/chain/index.js";
import {defaultChainOptions} from "../../../src/chain/options.js";
import {BeaconDb} from "../../../src/db/index.js";
import {ExecutionEngineDisabled} from "../../../src/execution/index.js";
import {ClockStopped} from "../../mocks/clock.js";
import {startIsolatedTmpBeaconDb} from "../../utils/db.js";
import {generateState} from "../../utils/state.js";

describe("BeaconChain persistToDisk", () => {
  const config = getConfig(ForkName.phase0);
  const anchorSlot = 3 * SLOTS_PER_EPOCH;
  let db: BeaconDb;
  let dataDir: string;
  let closeDb: () => Promise<void>;

  beforeEach(async () => {
    ({db, dataDir, close: closeDb} = await startIsolatedTmpBeaconDb(config, "lodestar-persist-to-disk-"));
  });

  afterEach(async () => {
    await closeDb();
  });

  for (const {isAnchorStateFinalized, archivedSlots} of [
    {isAnchorStateFinalized: true, archivedSlots: [anchorSlot]},
    {isAnchorStateFinalized: false, archivedSlots: []},
  ]) {
    it(`persists the op pool after starting from ${isAnchorStateFinalized ? "a finalized" : "an unfinalized"} state`, async () => {
      const finalizedCheckpoint = {epoch: 1, root: new Uint8Array(32).fill(1)};
      const currentJustifiedCheckpoint = {epoch: 2, root: new Uint8Array(32).fill(2)};
      const latestBlockHeader = ssz.phase0.BeaconBlockHeader.defaultValue();
      latestBlockHeader.slot = anchorSlot;
      latestBlockHeader.parentRoot = currentJustifiedCheckpoint.root;
      const blockRoots = ssz.phase0.BeaconState.defaultValue().blockRoots;
      blockRoots.fill(finalizedCheckpoint.root, SLOTS_PER_EPOCH, 2 * SLOTS_PER_EPOCH);
      blockRoots.fill(currentJustifiedCheckpoint.root, 2 * SLOTS_PER_EPOCH, anchorSlot);
      const state = generateState(
        {slot: anchorSlot, latestBlockHeader, blockRoots, finalizedCheckpoint, currentJustifiedCheckpoint},
        config,
        true
      );
      const beaconConfig = createBeaconConfig(config, state.genesisValidatorsRoot);
      const chain = new BeaconChain(
        {
          ...defaultChainOptions,
          blsVerifyAllMainThread: true,
          disableLightClientServer: true,
          disablePrepareNextSlot: true,
          nHistoricalStatesFileDataStore: false,
        },
        {
          privateKey: await generateKeyPair("secp256k1"),
          config: beaconConfig,
          pubkeyCache,
          db,
          dataDir,
          dbName: ".",
          logger: testLogger(),
          processShutdownCallback: () => {},
          clock: new ClockStopped(anchorSlot),
          metrics: null,
          validatorMonitor: null,
          anchorState: new BeaconStateView(createCachedBeaconState(state, {config: beaconConfig, pubkeyCache})),
          isAnchorStateFinalized,
          earliestAvailableSlot: anchorSlot,
          executionEngine: new ExecutionEngineDisabled(),
        }
      );

      try {
        chain.opPool.insertVoluntaryExit(ssz.phase0.SignedVoluntaryExit.defaultValue());
        await chain.persistToDisk();

        expect(await db.stateArchive.keys()).toEqual(archivedSlots);
        expect(await db.voluntaryExit.values()).toHaveLength(1);
      } finally {
        await chain.close();
      }
    });
  }
});
