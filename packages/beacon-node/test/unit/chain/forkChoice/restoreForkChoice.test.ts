import {generateKeyPair} from "@libp2p/crypto/keys";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {BeaconConfig, createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {testLogger} from "@lodestar/logger/test-utils";
import {SecretKey} from "@lodestar/native/blst";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {
  DataAvailabilityStatus,
  ExecutionPayloadStatus,
  IBeaconStateView,
  createBeaconStateView,
  getBlockProposerSignatureSet,
  getRandaoRevealSignatureSet,
} from "@lodestar/state-transition";
import {phase0, ssz} from "@lodestar/types";
import {fromHex, toRootHex} from "@lodestar/utils";
import {BlockInputPreData, BlockInputSource} from "../../../../src/chain/blocks/blockInput/index.js";
import {RestoredForkChoice, loadPersistedForkChoice} from "../../../../src/chain/forkChoice/loadPersistedForkChoice.js";
import {ForkChoiceSnapshotStore} from "../../../../src/chain/forkChoice/snapshotStore.js";
import {BeaconChain} from "../../../../src/chain/index.js";
import {defaultChainOptions} from "../../../../src/chain/options.js";
import {RegenCaller} from "../../../../src/chain/regen/interface.js";
import {BeaconDb} from "../../../../src/db/index.js";
import {ExecutionEngineDisabled} from "../../../../src/execution/index.js";
import {ClockEvent} from "../../../../src/util/clock.js";
import {ClockStopped} from "../../../mocks/clock.js";
import {startIsolatedTmpBeaconDb} from "../../../utils/db.js";
import {generateState} from "../../../utils/state.js";

describe("chain restored from a persisted fork choice", () => {
  const chainConfig = getConfig(ForkName.phase0);
  let db: BeaconDb;
  let dataDir: string;
  let closeDb: () => Promise<void>;

  beforeEach(async () => {
    ({db, dataDir, close: closeDb} = await startIsolatedTmpBeaconDb(chainConfig, "lodestar-restore-fork-choice-"));
  });

  afterEach(async () => {
    await closeDb();
  });

  async function createChain(
    config: BeaconConfig,
    anchorState: IBeaconStateView,
    clock: ClockStopped,
    restoredForkChoice: RestoredForkChoice | null = null
  ): Promise<BeaconChain> {
    return new BeaconChain(
      {
        ...defaultChainOptions,
        blsVerifyAllMainThread: true,
        disableArchiveOnCheckpoint: true,
        disableLightClientServer: true,
        disableOnBlockError: true,
        disablePrepareNextSlot: true,
        nHistoricalStatesFileDataStore: false,
      },
      {
        privateKey: await generateKeyPair("secp256k1"),
        config,
        pubkeyCache,
        db,
        dataDir,
        dbName: ".",
        logger: testLogger(),
        processShutdownCallback: () => {},
        clock,
        metrics: null,
        validatorMonitor: null,
        anchorState,
        isAnchorStateFinalized: true,
        earliestAvailableSlot: 0,
        executionEngine: new ExecutionEngineDisabled(),
        restoredForkChoice,
      }
    );
  }

  const checkpointSlot = 2 * SLOTS_PER_EPOCH;
  for (const {id, reorgedParentSlot} of [
    {id: "in the epoch of the next finalized checkpoint", reorgedParentSlot: checkpointSlot + 1},
    // Far enough from finality for the snapshot to come with a seed state newer than the next finalized checkpoint
    {id: "past the seed state distance", reorgedParentSlot: checkpointSlot + SLOTS_PER_EPOCH + 1},
  ]) {
    it(`keeps the states to replay from once finality prunes their ancestors, head ${id}`, async () => {
      const genesisState = generateState({slot: 0}, chainConfig, true);
      genesisState.genesisTime = 0;
      const config = createBeaconConfig(chainConfig, genesisState.genesisValidatorsRoot);
      const anchorState = createBeaconStateView({
        nativeStateTransition: true,
        config,
        stateBytes: genesisState.serialize(),
      });
      const clock = new ClockStopped(0);
      const headSlot = reorgedParentSlot + 1;

      const roots = new Map<number, string>();
      const chain = await createChain(config, anchorState, clock);
      try {
        for (const slot of [SLOTS_PER_EPOCH - 1, checkpointSlot, reorgedParentSlot, headSlot]) {
          const block = buildSignedBlock(config, chain.getHeadState(), slot);
          const blockRootHex = toRootHex(ssz.phase0.BeaconBlock.hashTreeRoot(block.message));
          roots.set(slot, blockRootHex);
          clock.setSlot(slot);
          clock.emit(ClockEvent.slot, slot);
          await chain.processBlock(
            BlockInputPreData.createFromBlock({
              block,
              blockRootHex,
              forkName: ForkName.phase0,
              source: BlockInputSource.gossip,
              seenTimestampSec: 0,
              daOutOfRange: false,
            })
          );
        }
        await chain.persistToDisk();
      } finally {
        await chain.close();
      }

      const restored = await loadPersistedForkChoice({
        config,
        forkChoiceOpts: {},
        store: new ForkChoiceSnapshotStore(dataDir),
        db,
        anchorState,
        currentSlot: headSlot,
        logger: testLogger(),
        metrics: null,
      });
      expect(restored?.head.blockRoot).toBe(roots.get(headSlot));

      const restarted = await createChain(config, anchorState, clock, restored);
      try {
        await restarted.init();
        const rootHex = roots.get(checkpointSlot) ?? "";
        const checkpoint = {epoch: checkpointSlot / SLOTS_PER_EPOCH, root: fromHex(rootHex), rootHex};
        restarted.forkChoice.prune(rootHex);

        // A block that reorgs the restored head
        const block = ssz.phase0.BeaconBlock.defaultValue();
        block.slot = headSlot + 1;
        block.parentRoot = fromHex(roots.get(reorgedParentSlot) ?? "");
        const preState = await restarted.regen.getPreState(
          block,
          {dontTransferCache: true},
          RegenCaller.processBlocksInEpoch
        );
        expect(preState.latestBlockHeader.slot).toBe(reorgedParentSlot);

        const checkpointState = (await restarted.getStateOrBytesByCheckpoint(checkpoint))?.state;
        expect(checkpointState).toMatchObject({slot: checkpointSlot});
      } finally {
        await restarted.close();
      }
    });
  }
});

function buildSignedBlock(config: BeaconConfig, parentState: IBeaconStateView, slot: number): phase0.SignedBeaconBlock {
  const preState = parentState.processSlots(slot, {dontTransferCache: true});
  const block = ssz.phase0.SignedBeaconBlock.defaultValue();
  block.message.slot = slot;
  block.message.proposerIndex = preState.getBeaconProposer(slot);
  block.message.parentRoot = ssz.phase0.BeaconBlockHeader.hashTreeRoot(preState.latestBlockHeader);
  const proposerKey = SecretKey.fromBytes(Buffer.alloc(32, block.message.proposerIndex + 1));
  block.message.body.randaoReveal = proposerKey
    .sign(getRandaoRevealSignatureSet(config, block.message).signingRoot)
    .toBytes();
  block.message.stateRoot = preState
    .stateTransition(
      {block},
      {
        executionPayloadStatus: ExecutionPayloadStatus.valid,
        dataAvailabilityStatus: DataAvailabilityStatus.PreData,
        verifyStateRoot: false,
        verifyProposer: false,
        dontTransferCache: true,
      },
      {}
    )
    .hashTreeRoot();
  block.signature = proposerKey.sign(getBlockProposerSignatureSet(config, block).signingRoot).toBytes();
  return block;
}
