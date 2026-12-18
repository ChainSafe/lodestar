import {describe, expect, it, vi} from "vitest";
import {createBeaconConfig, createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {testLogger} from "@lodestar/logger/test-utils";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {
  CURRENT_SYNC_COMMITTEE_DEPTH_GLOAS,
  CURRENT_SYNC_COMMITTEE_GINDEX_GLOAS,
  EXECUTION_BLOCK_HASH_GINDEX_GLOAS,
  FINALIZED_ROOT_DEPTH_GLOAS,
  FINALIZED_ROOT_GINDEX_GLOAS,
  ForkName,
  NEXT_SYNC_COMMITTEE_DEPTH_GLOAS,
  NEXT_SYNC_COMMITTEE_GINDEX_GLOAS,
  SLOTS_PER_EPOCH,
  SYNC_COMMITTEE_SIZE,
} from "@lodestar/params";
import {BeaconStateGloas, createBeaconStateView, isStatePostAltair} from "@lodestar/state-transition";
import {LightClientUpdate, altair, gloas, ssz} from "@lodestar/types";
import {toRootHex, verifyMerkleBranch} from "@lodestar/utils";
import {
  LightClientServer,
  SyncAttestedData,
  blockToLightClientHeader,
} from "../../../../src/chain/lightClient/index.js";
import {getSyncCommitteesWitness} from "../../../../src/chain/lightClient/proofs.js";
import {IBeaconDb} from "../../../../src/db/index.js";
import {startIsolatedTmpBeaconDb} from "../../../utils/db.js";
import {generateState} from "../../../utils/state.js";

const config = createChainForkConfig({
  ...defaultChainConfig,
  ALTAIR_FORK_EPOCH: 1,
  BELLATRIX_FORK_EPOCH: 2,
  CAPELLA_FORK_EPOCH: 3,
  DENEB_FORK_EPOCH: 4,
  ELECTRA_FORK_EPOCH: 5,
  FULU_FORK_EPOCH: 6,
  GLOAS_FORK_EPOCH: 7,
});
const gloasSlot = 7 * SLOTS_PER_EPOCH;

function zeroBranch(length: number): Uint8Array[] {
  return Array.from({length}, () => new Uint8Array(32));
}

describe("Gloas light client server", () => {
  it("persists native witnesses and serves valid Gloas bootstrap and update branches", async () => {
    const config = createBeaconConfig(getConfig(ForkName.gloas), new Uint8Array(32));
    const value = (generateState({slot: 3 * SLOTS_PER_EPOCH + 3}, config, true) as BeaconStateGloas).toValue();
    value.inactivityScores = value.validators.map(() => 0);
    value.nextSyncCommittee.pubkeys = value.nextSyncCommittee.pubkeys.map(
      (_, i) => value.validators[(i + 1) % value.validators.length].pubkey
    );
    const finalizedBlock = ssz.gloas.BeaconBlock.defaultValue();
    finalizedBlock.slot = SLOTS_PER_EPOCH;
    const finalizedRoot = ssz.gloas.BeaconBlock.hashTreeRoot(finalizedBlock);
    value.finalizedCheckpoint = {epoch: 1, root: finalizedRoot};
    const treeState = ssz.gloas.BeaconState.toViewDU(value);
    const stateRoot = treeState.hashTreeRoot();
    const expectedWitness = getSyncCommitteesWitness(ForkName.gloas, treeState);
    pubkeyCache.ensureCapacity(value.validators.length);
    const native = createBeaconStateView({
      nativeStateTransition: true,
      config,
      stateBytes: treeState.serialize(),
    });
    const {db, close} = await startIsolatedTmpBeaconDb(config, "lodestar-native-light-client-");
    try {
      if (!isStatePostAltair(native)) throw Error("Expected a post-Altair native state");
      const server = new LightClientServer(
        {},
        {
          config,
          db,
          clock: {} as never,
          metrics: null,
          emitter: {} as never,
          logger: testLogger(),
          signal: new AbortController().signal,
        }
      );
      const block = ssz.gloas.BeaconBlock.defaultValue();
      block.slot = value.slot;
      block.stateRoot = stateRoot;
      const blockRoot = ssz.gloas.BeaconBlock.hashTreeRoot(block);
      await db.checkpointHeader.put(finalizedRoot, blockToLightClientHeader(ForkName.gloas, finalizedBlock));

      // Exercise the real import path and repository codec that rejected the old
      // native shared multiproof, then read the persisted witness back from disk.
      await server["persistPostBlockImportData"](block, native, block.slot - 1);
      native.release();
      const witness = await db.syncCommitteeWitness.get(blockRoot);
      if (!witness) throw Error("Expected a persisted sync committee witness");
      expect(witness.witness).toEqual([]);
      expect(toRootHex(witness.currentSyncCommitteeRoot)).toBe(toRootHex(expectedWitness.currentSyncCommitteeRoot));
      expect(toRootHex(witness.nextSyncCommitteeRoot)).toBe(toRootHex(expectedWitness.nextSyncCommitteeRoot));
      expect(witness.currentSyncCommitteeBranch?.map(toRootHex)).toEqual(
        expectedWitness.currentSyncCommitteeBranch?.map(toRootHex)
      );
      expect(witness.nextSyncCommitteeBranch?.map(toRootHex)).toEqual(
        expectedWitness.nextSyncCommitteeBranch?.map(toRootHex)
      );
      const bootstrap = await server.getBootstrap(blockRoot);
      expect(() => ssz.gloas.LightClientBootstrap.serialize(bootstrap as gloas.LightClientBootstrap)).not.toThrow();
      expect(
        verifyMerkleBranch(
          ssz.altair.SyncCommittee.hashTreeRoot(bootstrap.currentSyncCommittee),
          bootstrap.currentSyncCommitteeBranch,
          CURRENT_SYNC_COMMITTEE_DEPTH_GLOAS,
          CURRENT_SYNC_COMMITTEE_GINDEX_GLOAS % 2 ** CURRENT_SYNC_COMMITTEE_DEPTH_GLOAS,
          bootstrap.header.beacon.stateRoot
        )
      ).toBe(true);
      bootstrap.currentSyncCommitteeBranch[0][0] ^= 1;
      expect(
        verifyMerkleBranch(
          ssz.altair.SyncCommittee.hashTreeRoot(bootstrap.currentSyncCommittee),
          bootstrap.currentSyncCommitteeBranch,
          CURRENT_SYNC_COMMITTEE_DEPTH_GLOAS,
          CURRENT_SYNC_COMMITTEE_GINDEX_GLOAS % 2 ** CURRENT_SYNC_COMMITTEE_DEPTH_GLOAS,
          bootstrap.header.beacon.stateRoot
        )
      ).toBe(false);

      const attestedData = server["prevHeadData"].get(toRootHex(blockRoot));
      if (!attestedData) throw Error("Expected the native finalized checkpoint proof");
      await storeBestUpdate(server, ssz.altair.SyncAggregate.defaultValue(), block.slot + 1, attestedData);
      const update = await db.bestLightClientUpdate.get(0);
      if (!update) throw Error("Expected a persisted light-client update");
      expect(() => ssz.gloas.LightClientUpdate.serialize(update as gloas.LightClientUpdate)).not.toThrow();
      expect(
        verifyMerkleBranch(
          ssz.altair.SyncCommittee.hashTreeRoot(update.nextSyncCommittee),
          update.nextSyncCommitteeBranch,
          NEXT_SYNC_COMMITTEE_DEPTH_GLOAS,
          NEXT_SYNC_COMMITTEE_GINDEX_GLOAS % 2 ** NEXT_SYNC_COMMITTEE_DEPTH_GLOAS,
          update.attestedHeader.beacon.stateRoot
        )
      ).toBe(true);
      update.nextSyncCommitteeBranch[0][0] ^= 1;
      expect(
        verifyMerkleBranch(
          ssz.altair.SyncCommittee.hashTreeRoot(update.nextSyncCommittee),
          update.nextSyncCommitteeBranch,
          NEXT_SYNC_COMMITTEE_DEPTH_GLOAS,
          NEXT_SYNC_COMMITTEE_GINDEX_GLOAS % 2 ** NEXT_SYNC_COMMITTEE_DEPTH_GLOAS,
          update.attestedHeader.beacon.stateRoot
        )
      ).toBe(false);
      expect(ssz.phase0.BeaconBlockHeader.hashTreeRoot(update.finalizedHeader.beacon)).toEqual(finalizedRoot);
      expect(
        verifyMerkleBranch(
          finalizedRoot,
          update.finalityBranch,
          FINALIZED_ROOT_DEPTH_GLOAS,
          FINALIZED_ROOT_GINDEX_GLOAS % 2 ** FINALIZED_ROOT_DEPTH_GLOAS,
          update.attestedHeader.beacon.stateRoot
        )
      ).toBe(true);
      update.finalityBranch[0][0] ^= 1;
      expect(
        verifyMerkleBranch(
          finalizedRoot,
          update.finalityBranch,
          FINALIZED_ROOT_DEPTH_GLOAS,
          FINALIZED_ROOT_GINDEX_GLOAS % 2 ** FINALIZED_ROOT_DEPTH_GLOAS,
          update.attestedHeader.beacon.stateRoot
        )
      ).toBe(false);
    } finally {
      native.release();
      await close();
    }
  });

  it("creates a header with a valid execution block hash proof", () => {
    const block = ssz.gloas.BeaconBlock.defaultValue();
    block.slot = gloasSlot;
    block.body.signedExecutionPayloadBid.message.parentBlockHash = new Uint8Array(32).fill(0xaa);

    const header = blockToLightClientHeader(ForkName.gloas, block);
    if (!("executionBlockHash" in header)) {
      throw Error("Expected a Gloas light client header");
    }

    const depth = Math.floor(Math.log2(Number(EXECUTION_BLOCK_HASH_GINDEX_GLOAS)));
    const index = Number(EXECUTION_BLOCK_HASH_GINDEX_GLOAS) % 2 ** depth;
    expect(header.executionBlockHash).toEqual(block.body.signedExecutionPayloadBid.message.parentBlockHash);
    expect(
      verifyMerkleBranch(header.executionBlockHash, header.executionBranch, depth, index, header.beacon.bodyRoot)
    ).toBe(true);
  });

  it("stores a serializable non-finality update with Gloas zero values", async () => {
    const putBestUpdate = vi.fn(async (_period: number, _update: LightClientUpdate) => undefined);
    const nextSyncCommitteeRoot = new Uint8Array(32).fill(0xbb);
    const syncCommitteeWitness = {
      witness: [],
      currentSyncCommitteeRoot: new Uint8Array(32).fill(0xaa),
      nextSyncCommitteeRoot,
      currentSyncCommitteeBranch: zeroBranch(CURRENT_SYNC_COMMITTEE_DEPTH_GLOAS),
      nextSyncCommitteeBranch: zeroBranch(NEXT_SYNC_COMMITTEE_DEPTH_GLOAS),
    };
    const nextSyncCommittee = ssz.altair.SyncCommittee.defaultValue();
    const db = {
      bestLightClientUpdate: {get: vi.fn(async () => null), put: putBestUpdate},
      syncCommitteeWitness: {get: vi.fn(async () => syncCommitteeWitness)},
      syncCommittee: {get: vi.fn(async () => nextSyncCommittee)},
    } as unknown as IBeaconDb;
    const server = new LightClientServer(
      {},
      {
        config,
        db,
        clock: {} as never,
        metrics: null,
        emitter: {} as never,
        logger: {debug: vi.fn(), error: vi.fn()} as never,
        signal: new AbortController().signal,
      }
    );
    const attestedHeader = ssz.gloas.LightClientHeader.defaultValue();
    attestedHeader.beacon.slot = gloasSlot;
    const attestedData: SyncAttestedData = {
      attestedHeader,
      blockRoot: new Uint8Array(32),
      finalizedCheckpoint: {epoch: 0, root: new Uint8Array(32)},
      finalityBranch: zeroBranch(FINALIZED_ROOT_DEPTH_GLOAS),
    };

    await storeBestUpdate(server, ssz.altair.SyncAggregate.defaultValue(), gloasSlot + 1, attestedData);
    await storeBestUpdate(server, ssz.altair.SyncAggregate.defaultValue(), gloasSlot + 1, attestedData);

    expect(putBestUpdate).toHaveBeenCalledTimes(2);
    const update = putBestUpdate.mock.calls[0][1] as gloas.LightClientUpdate;
    const nextUpdate = putBestUpdate.mock.calls[1][1] as gloas.LightClientUpdate;
    const zeroUpdate = ssz.gloas.LightClientUpdate.defaultValue();
    expect(update.finalizedHeader).toEqual(zeroUpdate.finalizedHeader);
    expect(update.finalityBranch).toEqual(zeroUpdate.finalityBranch);
    expect(nextUpdate.finalizedHeader).toBe(update.finalizedHeader);
    expect(nextUpdate.finalityBranch).toBe(update.finalityBranch);
    expect(() => ssz.gloas.LightClientUpdate.serialize(update)).not.toThrow();
  });

  it("serves the finality branch with an empty finalized header at genesis", async () => {
    const finalityBranch = Array.from({length: FINALIZED_ROOT_DEPTH_GLOAS}, (_, i) => new Uint8Array(32).fill(i + 1));
    const {server, putBestUpdate} = createServerForFinalityTest();

    const attestedHeader = ssz.gloas.LightClientHeader.defaultValue();
    attestedHeader.beacon.slot = gloasSlot;
    await storeBestUpdate(server, ssz.altair.SyncAggregate.defaultValue(), gloasSlot + 1, {
      attestedHeader,
      blockRoot: new Uint8Array(32),
      finalizedCheckpoint: {epoch: 0, root: new Uint8Array(32)},
      finalityBranch,
    });

    const update = putBestUpdate.mock.calls[0][1] as gloas.LightClientUpdate;
    const zeroUpdate = ssz.gloas.LightClientUpdate.defaultValue();
    expect(update.finalizedHeader).toEqual(zeroUpdate.finalizedHeader);
    expect(update.finalityBranch).toEqual(finalityBranch);
  });

  it("serves no finality when the finalized header is not available", async () => {
    const {server, putBestUpdate} = createServerForFinalityTest();

    const attestedHeader = ssz.gloas.LightClientHeader.defaultValue();
    attestedHeader.beacon.slot = gloasSlot;
    await storeBestUpdate(server, ssz.altair.SyncAggregate.defaultValue(), gloasSlot + 1, {
      attestedHeader,
      blockRoot: new Uint8Array(32),
      finalizedCheckpoint: {epoch: 1, root: new Uint8Array(32).fill(0xcc)},
      finalityBranch: Array.from({length: FINALIZED_ROOT_DEPTH_GLOAS}, () => new Uint8Array(32).fill(0xdd)),
    });

    const update = putBestUpdate.mock.calls[0][1] as gloas.LightClientUpdate;
    const zeroUpdate = ssz.gloas.LightClientUpdate.defaultValue();
    expect(update.finalizedHeader).toEqual(zeroUpdate.finalizedHeader);
    expect(update.finalityBranch).toEqual(zeroUpdate.finalityBranch);
  });
});

describe("light client server forwarded gossip updates", () => {
  function finalityUpdate(finalizedSlot: number, participants: number): altair.LightClientFinalityUpdate {
    const update = ssz.altair.LightClientFinalityUpdate.defaultValue();
    update.finalizedHeader.beacon.slot = finalizedSlot;
    for (let i = 0; i < participants; i++) update.syncAggregate.syncCommitteeBits.set(i, true);
    return update;
  }

  function optimisticUpdate(attestedSlot: number): altair.LightClientOptimisticUpdate {
    const update = ssz.altair.LightClientOptimisticUpdate.defaultValue();
    update.attestedHeader.beacon.slot = attestedSlot;
    return update;
  }

  // Supermajority is > 2/3 of the sync committee
  const supermajority = Math.floor((SYNC_COMMITTEE_SIZE * 2) / 3) + 1;
  const noSupermajority = Math.floor((SYNC_COMMITTEE_SIZE * 2) / 3);

  it("accepts finality updates with a greater finalized slot", () => {
    const {server} = createServerForFinalityTest();
    expect(server.isFinalityUpdateNewerThanForwarded(finalityUpdate(64, supermajority))).toBe(true);

    server.onFinalityUpdateForwarded(finalityUpdate(64, supermajority));
    expect(server.isFinalityUpdateNewerThanForwarded(finalityUpdate(63, supermajority))).toBe(false);
    expect(server.isFinalityUpdateNewerThanForwarded(finalityUpdate(64, supermajority))).toBe(false);
    expect(server.isFinalityUpdateNewerThanForwarded(finalityUpdate(96, noSupermajority))).toBe(true);
  });

  it("accepts a finality update for the same finalized slot only when it first reaches supermajority", () => {
    const {server} = createServerForFinalityTest();
    server.onFinalityUpdateForwarded(finalityUpdate(64, noSupermajority));
    expect(server.isFinalityUpdateNewerThanForwarded(finalityUpdate(64, noSupermajority))).toBe(false);
    expect(server.isFinalityUpdateNewerThanForwarded(finalityUpdate(64, supermajority))).toBe(true);

    server.onFinalityUpdateForwarded(finalityUpdate(64, supermajority));
    expect(server.isFinalityUpdateNewerThanForwarded(finalityUpdate(64, supermajority))).toBe(false);

    // Forwarding an older update does not lower the record
    server.onFinalityUpdateForwarded(finalityUpdate(32, noSupermajority));
    expect(server.isFinalityUpdateNewerThanForwarded(finalityUpdate(64, supermajority))).toBe(false);
  });

  it("accepts optimistic updates with a greater attested slot", () => {
    const {server} = createServerForFinalityTest();
    expect(server.isOptimisticUpdateNewerThanForwarded(optimisticUpdate(10))).toBe(true);

    server.onOptimisticUpdateForwarded(optimisticUpdate(10));
    expect(server.isOptimisticUpdateNewerThanForwarded(optimisticUpdate(9))).toBe(false);
    expect(server.isOptimisticUpdateNewerThanForwarded(optimisticUpdate(10))).toBe(false);
    expect(server.isOptimisticUpdateNewerThanForwarded(optimisticUpdate(11))).toBe(true);

    // Forwarding an older update does not lower the record
    server.onOptimisticUpdateForwarded(optimisticUpdate(5));
    expect(server.isOptimisticUpdateNewerThanForwarded(optimisticUpdate(10))).toBe(false);
  });
});

function createServerForFinalityTest(): {
  server: LightClientServer;
  putBestUpdate: ReturnType<typeof vi.fn>;
} {
  const putBestUpdate = vi.fn(async (_period: number, _update: LightClientUpdate) => undefined);
  const db = {
    bestLightClientUpdate: {get: vi.fn(async () => null), put: putBestUpdate},
    syncCommitteeWitness: {
      get: vi.fn(async () => ({
        witness: [],
        currentSyncCommitteeRoot: new Uint8Array(32).fill(0xaa),
        nextSyncCommitteeRoot: new Uint8Array(32).fill(0xbb),
        currentSyncCommitteeBranch: zeroBranch(CURRENT_SYNC_COMMITTEE_DEPTH_GLOAS),
        nextSyncCommitteeBranch: zeroBranch(NEXT_SYNC_COMMITTEE_DEPTH_GLOAS),
      })),
    },
    syncCommittee: {get: vi.fn(async () => ssz.altair.SyncCommittee.defaultValue())},
    // Finalized header is never available in this setup
    checkpointHeader: {get: vi.fn(async () => null)},
  } as unknown as IBeaconDb;
  const server = new LightClientServer(
    {},
    {
      config,
      db,
      clock: {} as never,
      metrics: null,
      emitter: {} as never,
      logger: {debug: vi.fn(), error: vi.fn()} as never,
      signal: new AbortController().signal,
    }
  );
  return {server, putBestUpdate};
}

async function storeBestUpdate(
  server: LightClientServer,
  syncAggregate: altair.SyncAggregate,
  signatureSlot: number,
  attestedData: SyncAttestedData
): Promise<void> {
  const built = await server["buildUpdate"](attestedData, syncAggregate, signatureSlot);
  if (!built) throw Error("Expected a built light-client update");
  await server["maybeStoreNewBestUpdate"](0, built);
}
