import {generateKeyPair} from "@libp2p/crypto/keys";
import {describe, expect, it} from "vitest";
import {BeaconConfig, createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {testLogger} from "@lodestar/logger/test-utils";
import {SecretKey} from "@lodestar/native/blst";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {configureNativeChain} from "@lodestar/native/test-utils";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {
  BeaconStateView,
  DataAvailabilityStatus,
  ExecutionPayloadStatus,
  IBeaconStateView,
  createCachedBeaconState,
  getBlockProposerSignatureSet,
  getProposerSlashingSignatureSets,
  getRandaoRevealSignatureSet,
} from "@lodestar/state-transition";
import {phase0, ssz} from "@lodestar/types";
import {fromHex, toRootHex} from "@lodestar/utils";
import {BlockInputPreData, BlockInputSource} from "../../../../src/chain/blocks/blockInput/index.js";
import {BeaconChain, ChainEvent} from "../../../../src/chain/index.js";
import {defaultChainOptions} from "../../../../src/chain/options.js";
import {ExecutionEngineDisabled} from "../../../../src/execution/index.js";
import {ClockEvent} from "../../../../src/util/clock.js";
import {ClockStopped} from "../../../mocks/clock.js";
import {getMockedBeaconDb} from "../../../mocks/mockedBeaconDb.js";
import {generateState} from "../../../utils/state.js";

describe("chain / blocks / import checkpoint balances", () => {
  for (const {boundaryBlock, slashingSlot, expectedWeight} of [
    {boundaryBlock: false, slashingSlot: 31, expectedWeight: 0},
    {boundaryBlock: false, slashingSlot: 33, expectedWeight: 32},
    {boundaryBlock: true, slashingSlot: 31, expectedWeight: 0},
    {boundaryBlock: true, slashingSlot: 32, expectedWeight: 0},
    {boundaryBlock: true, slashingSlot: 33, expectedWeight: 32},
  ]) {
    it(`uses checkpoint weights with slot 32 ${boundaryBlock ? "occupied" : "skipped"} and slashing at ${slashingSlot}`, async () => {
      expect(SLOTS_PER_EPOCH).toBe(32);
      const config = getConfig(ForkName.phase0);
      const state = generateState({slot: 0}, config, true);
      state.genesisTime = 0;
      const beaconConfig = createBeaconConfig(config, state.genesisValidatorsRoot);
      const anchorState = new BeaconStateView(createCachedBeaconState(state, {config: beaconConfig, pubkeyCache}));
      const epochOneState = anchorState.processSlots(32, {dontTransferCache: true});
      const proposers = [anchorState.getBeaconProposer(31), ...[32, 33].map((s) => epochOneState.getBeaconProposer(s))];
      const slashedIndex = Array.from({length: state.validators.length}, (_, i) => i).find(
        (i) => !proposers.includes(i)
      );
      if (slashedIndex === undefined) throw Error("No validator available for slashing");
      const clock = new ClockStopped(0);
      configureNativeChain(beaconConfig, beaconConfig.genesisValidatorsRoot);
      const chain = new BeaconChain(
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
          config: beaconConfig,
          pubkeyCache,
          db: getMockedBeaconDb(),
          dataDir: ".",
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
        }
      );
      const checkpoints: {rootHex: string; slot: number}[] = [];
      chain.emitter.on(ChainEvent.checkpoint, (checkpoint, checkpointState) => {
        if (checkpoint.epoch === 1) {
          checkpoints.push({rootHex: toRootHex(checkpoint.root), slot: checkpointState.slot});
        }
      });

      try {
        const blockRoots = new Map<number, string>();
        for (const slot of boundaryBlock ? [31, 32, 33] : [31, 33]) {
          const block = buildSignedBlock(
            beaconConfig,
            chain.getHeadState(),
            slot,
            slot === slashingSlot ? slashedIndex : undefined
          );
          const blockRootHex = toRootHex(ssz.phase0.BeaconBlock.hashTreeRoot(block.message));
          blockRoots.set(slot, blockRootHex);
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

        const previousRootHex = blockRoots.get(31);
        const checkpointRootHex = blockRoots.get(boundaryBlock ? 32 : 31);
        if (previousRootHex === undefined || checkpointRootHex === undefined) throw Error("Missing checkpoint block");
        expect(chain.getHeadState().slot).toBe(33);
        expect(chain.getHeadState().getEffectiveBalanceIncrementsZeroInactive()[slashedIndex]).toBe(0);
        expect(
          chain.checkpointBalancesCache.get({epoch: 1, root: fromHex(checkpointRootHex), rootHex: checkpointRootHex})?.[
            slashedIndex
          ]
        ).toBe(expectedWeight);
        expect(checkpoints).toContainEqual({rootHex: checkpointRootHex, slot: 32});
        if (boundaryBlock) {
          expect(
            chain.checkpointBalancesCache.get({epoch: 1, root: fromHex(previousRootHex), rootHex: previousRootHex})
          ).toBeUndefined();
        }
      } finally {
        await chain.close();
      }
    });
  }
});

function buildSignedBlock(
  config: BeaconConfig,
  parentState: IBeaconStateView,
  slot: number,
  slashedIndex?: number
): phase0.SignedBeaconBlock {
  const preState = parentState.processSlots(slot, {dontTransferCache: true});
  const block = ssz.phase0.SignedBeaconBlock.defaultValue();
  block.message.slot = slot;
  block.message.proposerIndex = preState.getBeaconProposer(slot);
  block.message.parentRoot = ssz.phase0.BeaconBlockHeader.hashTreeRoot(preState.latestBlockHeader);
  const proposerKey = SecretKey.fromBytes(Buffer.alloc(32, block.message.proposerIndex + 1));
  block.message.body.randaoReveal = proposerKey
    .sign(getRandaoRevealSignatureSet(config, block.message).signingRoot)
    .toBytes();
  if (slashedIndex !== undefined) {
    const slashing = ssz.phase0.ProposerSlashing.defaultValue();
    slashing.signedHeader1.message.proposerIndex = slashedIndex;
    slashing.signedHeader2.message.proposerIndex = slashedIndex;
    slashing.signedHeader2.message.bodyRoot = Buffer.alloc(32, 1);
    const key = SecretKey.fromBytes(Buffer.alloc(32, slashedIndex + 1));
    const signatureSets = getProposerSlashingSignatureSets(config, slot, slashing);
    slashing.signedHeader1.signature = key.sign(signatureSets[0].signingRoot).toBytes();
    slashing.signedHeader2.signature = key.sign(signatureSets[1].signingRoot).toBytes();
    block.message.body.proposerSlashings = [slashing];
  }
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
