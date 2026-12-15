import {describe, expect, it, vi} from "vitest";
import {routes} from "@lodestar/api";
import {createBeaconConfig, createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {testLogger} from "@lodestar/logger/test-utils";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {
  CURRENT_SYNC_COMMITTEE_DEPTH_GLOAS,
  CURRENT_SYNC_COMMITTEE_GINDEX_GLOAS,
  EPOCHS_PER_SYNC_COMMITTEE_PERIOD,
  EXECUTION_BLOCK_HASH_GINDEX_GLOAS,
  FINALIZED_ROOT_DEPTH_GLOAS,
  FINALIZED_ROOT_GINDEX_GLOAS,
  ForkName,
  NEXT_SYNC_COMMITTEE_DEPTH_GLOAS,
  NEXT_SYNC_COMMITTEE_GINDEX_GLOAS,
  SLOTS_PER_EPOCH,
  SYNC_COMMITTEE_SIZE,
} from "@lodestar/params";
import {
  BeaconStateGloas,
  IBeaconStateViewAltair,
  createBeaconStateView,
  isStatePostAltair,
} from "@lodestar/state-transition";
import {LightClientUpdate, altair, gloas, ssz} from "@lodestar/types";
import {toRootHex, verifyMerkleBranch} from "@lodestar/utils";
import {
  BlockLightClientCache,
  LightClientServer,
  blockToLightClientHeader,
  extractAnchorData,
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
  it("persists native witnesses and rebuilds valid Gloas updates after witness pruning", async () => {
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
      await server.onImportBlock(block, native, block.slot - 1);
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

      await server.pruneNonCheckpointData([blockRoot]);
      expect(await db.syncCommitteeWitness.get(blockRoot)).toBeNull();

      const attestedData = server["blockData"].get(toRootHex(blockRoot));
      if (!attestedData?.finalizedCheckpoint) throw Error("Expected the native finalized checkpoint proof");
      const built = await server["buildUpdate"](ssz.altair.SyncAggregate.defaultValue(), block.slot + 1, attestedData);
      if (!built) throw Error("Expected a built light-client update");
      await db.bestLightClientUpdate.put(0, built.update);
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
    const nextSyncCommittee = ssz.altair.SyncCommittee.defaultValue();
    const db = {
      bestLightClientUpdate: {get: vi.fn(async () => null), put: putBestUpdate},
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
    const attestedData = createBlockData(gloasSlot);

    const built = await server["buildUpdate"](ssz.altair.SyncAggregate.defaultValue(), gloasSlot + 1, attestedData);
    const nextBuilt = await server["buildUpdate"](ssz.altair.SyncAggregate.defaultValue(), gloasSlot + 1, attestedData);
    if (!built || !nextBuilt) throw Error("Expected built light-client updates");
    await db.bestLightClientUpdate.put(0, built.update);
    await db.bestLightClientUpdate.put(0, nextBuilt.update);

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
    const {server} = createServerForFinalityTest();

    const built = await server["buildUpdate"](ssz.altair.SyncAggregate.defaultValue(), gloasSlot + 1, {
      ...createBlockData(gloasSlot),
      finalizedCheckpoint: {epoch: 0, root: new Uint8Array(32)},
      finalityBranch,
    });

    const zeroUpdate = ssz.gloas.LightClientUpdate.defaultValue();
    expect(built?.hasFinality).toBe(true);
    expect(built?.update.finalizedHeader).toEqual(zeroUpdate.finalizedHeader);
    expect(built?.update.finalityBranch).toEqual(finalityBranch);
  });

  it("serves no finality when the finalized header is not available", async () => {
    const {server} = createServerForFinalityTest();

    const built = await server["buildUpdate"](ssz.altair.SyncAggregate.defaultValue(), gloasSlot + 1, {
      ...createBlockData(gloasSlot),
      finalizedCheckpoint: {epoch: 1, root: new Uint8Array(32).fill(0xcc)},
      finalityBranch: Array.from({length: FINALIZED_ROOT_DEPTH_GLOAS}, () => new Uint8Array(32).fill(0xdd)),
    });

    const zeroUpdate = ssz.gloas.LightClientUpdate.defaultValue();
    expect(built?.hasFinality).toBe(false);
    expect(built?.update.finalizedHeader).toEqual(zeroUpdate.finalizedHeader);
    expect(built?.update.finalityBranch).toEqual(zeroUpdate.finalityBranch);
  });
});

describe("LightClientServer.updateHead", () => {
  const MAX_CACHED_SLOTS = 4 * EPOCHS_PER_SYNC_COMMITTEE_PERIOD * SLOTS_PER_EPOCH;
  const finalizedCheckpoint = {epoch: 0, root: new Uint8Array(32)};

  function chainOf(
    slots: number[],
    opts: {tag?: number; hasCompleteHistory?: boolean; withBestUpdate?: boolean} = {}
  ): Map<string, BlockLightClientCache> {
    const {tag = 0, hasCompleteHistory = true, withBestUpdate = true} = opts;
    const map = new Map<string, BlockLightClientCache>();
    let parent: Uint8Array = new Uint8Array(32);
    for (const slot of slots) {
      const data = createBlockData(slot);
      data.attestedHeader.beacon.parentRoot = parent;
      data.parentRootHex = toRootHex(parent);
      // Distinguishes branches that hold blocks at the same slots
      data.attestedHeader.beacon.proposerIndex = tag;
      data.blockRoot = ssz.phase0.BeaconBlockHeader.hashTreeRoot(data.attestedHeader.beacon);
      data.bestUpdateRoot = withBestUpdate ? toRootHex(data.blockRoot) : null;
      data.hasCompleteHistory = hasCompleteHistory;
      data.latestSignatureSlot = slot;
      map.set(toRootHex(data.blockRoot), data);
      parent = data.blockRoot;
    }
    return map;
  }

  function blockAt(chain: Map<string, BlockLightClientCache>, slot: number): BlockLightClientCache {
    for (const data of chain.values()) {
      if (data.attestedHeader.beacon.slot === slot) return data;
    }
    throw Error(`No block at slot ${slot}`);
  }

  function createServer(stored: LightClientUpdate | null): {
    server: LightClientServer;
    putBestUpdate: ReturnType<typeof vi.fn>;
    deleteBestUpdate: ReturnType<typeof vi.fn>;
  } {
    const putBestUpdate = vi.fn(async () => undefined);
    const deleteBestUpdate = vi.fn(async () => undefined);
    const db = {
      bestLightClientUpdate: {
        get: vi.fn(async () => stored),
        put: putBestUpdate,
        delete: deleteBestUpdate,
      },
      syncCommitteeWitness: {put: vi.fn(async () => undefined)},
      syncCommittee: {
        get: vi.fn(async () => ssz.altair.SyncCommittee.defaultValue()),
        has: vi.fn(async () => true),
        putBinary: vi.fn(async () => undefined),
      },
      checkpointHeader: {get: vi.fn(async () => null), put: vi.fn(async () => undefined)},
    } as unknown as IBeaconDb;
    const server = new LightClientServer(
      {maxCachedSyncPeriods: 4},
      {
        config,
        db,
        clock: {} as never,
        metrics: null,
        emitter: {emit: vi.fn()} as never,
        logger: {debug: vi.fn(), error: vi.fn()} as never,
        signal: new AbortController().signal,
      }
    );
    return {server, putBestUpdate, deleteBestUpdate};
  }

  function setBlockData(server: LightClientServer, data: Map<string, BlockLightClientCache>): void {
    for (const [rootHex, blockData] of data) server["blockData"].set(rootHex, blockData);
  }

  it("keeps the finalized block when its epoch starts with empty slots", async () => {
    const {server} = createServer(null);
    const epochStart = SLOTS_PER_EPOCH;
    const finalizedBlockSlot = epochStart + 8;
    const chain = chainOf([epochStart, finalizedBlockSlot, finalizedBlockSlot + 10]);
    setBlockData(server, chain);

    await server.updateHead(blockAt(chain, finalizedBlockSlot + 10).blockRoot, {
      epoch: 1,
      root: blockAt(chain, finalizedBlockSlot).blockRoot,
    });

    // The attested parent of the finalized block is kept to rebuild its update
    const remaining = [...server["blockData"].values()].map((data) => data.attestedHeader.beacon.slot);
    expect(remaining.sort((a, b) => a - b)).toEqual([epochStart, finalizedBlockSlot, finalizedBlockSlot + 10]);
  });

  it("leaves served updates untouched when the branch is not cached down to a period", async () => {
    const {server, putBestUpdate, deleteBestUpdate} = createServer(ssz.gloas.LightClientUpdate.defaultValue());
    const headSlot = EPOCHS_PER_SYNC_COMMITTEE_PERIOD * SLOTS_PER_EPOCH + 100;
    // The head's parent is missing from the cache, so the walk back to the first period stops
    const head = createBlockData(headSlot);
    head.blockRoot = ssz.phase0.BeaconBlockHeader.hashTreeRoot(head.attestedHeader.beacon);
    head.bestUpdateRoot = toRootHex(head.blockRoot);
    head.latestSignatureSlot = headSlot;
    server["blockData"].set(toRootHex(head.blockRoot), head);

    await server.updateHead(head.blockRoot, finalizedCheckpoint);

    expect(deleteBestUpdate).not.toHaveBeenCalled();
    expect(putBestUpdate).not.toHaveBeenCalled();
  });

  it("replaces the served update when the canonical branch changed at the same slots", async () => {
    const attestedSlot = SLOTS_PER_EPOCH + 4;
    const stale = chainOf([attestedSlot, attestedSlot + 1], {tag: 1});
    const {server} = createServer(null);
    const staleBuilt = await server["buildUpdate"](
      blockAt(stale, attestedSlot + 1).syncAggregate,
      attestedSlot + 1,
      blockAt(stale, attestedSlot)
    );
    if (!staleBuilt) throw Error("Expected a built update");

    const canonical = chainOf([attestedSlot, attestedSlot + 1], {tag: 2});
    const withStored = createServer(staleBuilt.update);
    setBlockData(withStored.server, canonical);

    await withStored.server.updateHead(blockAt(canonical, attestedSlot + 1).blockRoot, finalizedCheckpoint);

    expect(withStored.putBestUpdate).toHaveBeenCalledTimes(1);
    const written = withStored.putBestUpdate.mock.calls[0][1] as LightClientUpdate;
    expect(toRootHex(ssz.phase0.BeaconBlockHeader.hashTreeRoot(written.attestedHeader.beacon))).toEqual(
      toRootHex(blockAt(canonical, attestedSlot).blockRoot)
    );
  });

  it("does not rewrite the served update when the head is reported again", async () => {
    const attestedSlot = SLOTS_PER_EPOCH + 4;
    const chain = chainOf([attestedSlot, attestedSlot + 1]);
    const {server, putBestUpdate} = createServer(null);
    let served: LightClientUpdate | null = null;
    const db = server["db"].bestLightClientUpdate as unknown as {get: unknown};
    db.get = vi.fn(async () => served);
    putBestUpdate.mockImplementation(async (_period: number, update: LightClientUpdate) => {
      served = update;
    });
    setBlockData(server, chain);
    const head = blockAt(chain, attestedSlot + 1).blockRoot;
    const finalizedCheckpoint = {epoch: 0, root: new Uint8Array(32)};

    await server.updateHead(head, finalizedCheckpoint);
    expect(putBestUpdate).toHaveBeenCalledTimes(1);

    await server.updateHead(head, finalizedCheckpoint);
    expect(putBestUpdate).toHaveBeenCalledTimes(1);
  });

  it("reconciles the head period when an older period is not cached", async () => {
    const periodSlots = EPOCHS_PER_SYNC_COMMITTEE_PERIOD * SLOTS_PER_EPOCH;
    // Finality in period 0, head in period 1, the cache only reaches back to mid period 1
    const midSlot = periodSlots + periodSlots / 2;
    const chain = chainOf([midSlot, midSlot + 1]);
    const {server, putBestUpdate, deleteBestUpdate} = createServer(null);
    const stored = new Map<number, LightClientUpdate>([[0, ssz.altair.LightClientUpdate.defaultValue()]]);
    const db = server["db"].bestLightClientUpdate as unknown as {get: unknown};
    db.get = vi.fn(async (period: number) => stored.get(period) ?? null);
    setBlockData(server, chain);

    await server.updateHead(blockAt(chain, midSlot + 1).blockRoot, {epoch: 0, root: new Uint8Array(32)});

    expect(putBestUpdate.mock.calls.map((call) => call[0])).toEqual([1]);
    expect(deleteBestUpdate).not.toHaveBeenCalled();
  });

  it("stores the next sync committee when a block crosses a period boundary", async () => {
    const periodSlots = EPOCHS_PER_SYNC_COMMITTEE_PERIOD * SLOTS_PER_EPOCH;
    const {server} = createServer(null);
    const syncCommitteeDb = server["db"].syncCommittee as unknown as {
      has: unknown;
      putBinary: ReturnType<typeof vi.fn>;
    };
    syncCommitteeDb.has = vi.fn(async () => false);
    server["storedCurrentSyncCommittee"] = true;

    // First slot of period 2, parent in period 1
    await server.onImportBlock(createStubBlock(2 * periodSlots), createStubState(), 2 * periodSlots - 1);

    expect(syncCommitteeDb.putBinary).toHaveBeenCalledTimes(1);
  });

  it("does not read sync committees or retain the checkpoint view once they are stored", async () => {
    const {server} = createServer(null);
    server["storedCurrentSyncCommittee"] = true;
    const state = createStubState();
    const finalizedCheckpoint = state.finalizedCheckpoint;
    let committeeReads = 0;
    Object.defineProperty(state, "currentSyncCommittee", {get: () => ++committeeReads});
    Object.defineProperty(state, "nextSyncCommittee", {get: () => ++committeeReads});

    const input = server["extractBlockInput"](createStubBlock(gloasSlot + 2), state, gloasSlot + 1);

    expect(committeeReads).toBe(0);
    expect(input.currentSyncCommittee).toBeNull();
    expect(input.nextSyncCommittee).toBeNull();
    expect(input.finalizedCheckpoint).not.toBe(finalizedCheckpoint);
    expect(input.finalizedCheckpoint.root).not.toBe(finalizedCheckpoint.root);
  });

  it("recovers a complete history in the period after a skipped anchor", async () => {
    const periodSlots = EPOCHS_PER_SYNC_COMMITTEE_PERIOD * SLOTS_PER_EPOCH;
    const period = 1;
    const midSlot = period * periodSlots + 100;
    const nextPeriodStart = (period + 1) * periodSlots;
    const {server, deleteBestUpdate} = createServer(null);
    const stored = new Map<number, LightClientUpdate>([
      [period, ssz.altair.LightClientUpdate.defaultValue()],
      [period + 1, ssz.altair.LightClientUpdate.defaultValue()],
    ]);
    const db = server["db"].bestLightClientUpdate as unknown as {get: unknown};
    db.get = vi.fn(async (p: number) => stored.get(p) ?? null);

    // No anchor: collection starts mid period with an uncollected parent
    const roots = await importChain(server, [
      {slot: midSlot, parentBlockSlot: midSlot - 1},
      {slot: midSlot + 1},
      {slot: nextPeriodStart},
      {slot: nextPeriodStart + 1},
    ]);
    const head = roots[3];

    expect(server["blockData"].get(toRootHex(roots[0]))?.hasCompleteHistory).toBe(false);
    expect(server["blockData"].get(toRootHex(roots[2]))?.hasCompleteHistory).toBe(true);

    await server.updateHead(head, {epoch: 0, root: new Uint8Array(32)});

    expect(deleteBestUpdate.mock.calls.map((call) => call[0])).toEqual([period + 1]);
  });

  it("treats the first collected block of a period as complete after a restart at the boundary", async () => {
    const periodSlots = EPOCHS_PER_SYNC_COMMITTEE_PERIOD * SLOTS_PER_EPOCH;
    const {server} = createServer(null);

    // First block after the restart opens period 2, its parent in period 1 was never collected
    const [first] = await importChain(server, [{slot: 2 * periodSlots + 3, parentBlockSlot: 2 * periodSlots - 2}]);
    // First block after the restart in the middle of period 2
    const [mid] = await importChain(server, [{slot: 2 * periodSlots + 9, parentBlockSlot: 2 * periodSlots + 8}]);

    expect(server["blockData"].get(toRootHex(first))?.hasCompleteHistory).toBe(true);
    expect(server["blockData"].get(toRootHex(mid))?.hasCompleteHistory).toBe(false);
  });

  it("removes the update of a period without any block on the canonical branch", async () => {
    const periodSlots = EPOCHS_PER_SYNC_COMMITTEE_PERIOD * SLOTS_PER_EPOCH;
    // A block in period 1, then the next block in period 3: period 2 has no block
    // An incomplete history must not keep the earlier period's update in the empty period
    const chain = chainOf([periodSlots + 5, 3 * periodSlots + 5], {withBestUpdate: false, hasCompleteHistory: false});
    const {server, putBestUpdate, deleteBestUpdate} = createServer(null);
    const stored = new Map<number, LightClientUpdate>([[2, ssz.altair.LightClientUpdate.defaultValue()]]);
    const db = server["db"].bestLightClientUpdate as unknown as {get: unknown};
    db.get = vi.fn(async (period: number) => stored.get(period) ?? null);
    setBlockData(server, chain);

    await server.updateHead(blockAt(chain, 3 * periodSlots + 5).blockRoot, {epoch: 0, root: new Uint8Array(32)});

    expect(deleteBestUpdate.mock.calls.map((call) => call[0])).toEqual([2]);
    expect(putBestUpdate).not.toHaveBeenCalled();
  });

  it("does not push the latest updates again for a sibling signing block at the same slots", async () => {
    const attestedSlot = SLOTS_PER_EPOCH + 4;
    const chain = chainOf([attestedSlot]);
    const [first, second] = siblingSigningBlocks(blockAt(chain, attestedSlot), attestedSlot + 1);
    const {server} = createServer(null);
    const emit = server["emitter"].emit as ReturnType<typeof vi.fn>;
    setBlockData(server, chain);
    setBlockData(server, new Map([first, second].map((data) => [toRootHex(data.blockRoot), data])));

    await server.updateHead(first.blockRoot, finalizedCheckpoint);
    emit.mockClear();
    await server.updateHead(second.blockRoot, finalizedCheckpoint);

    // Gossip ignores both topics unless the attested or finalized header slot advances
    expect(emit.mock.calls.map((call) => call[0])).toEqual([]);
  });

  it("pushes the finality update again when a sibling reaches supermajority", async () => {
    const attestedSlot = SLOTS_PER_EPOCH + 4;
    const chain = chainOf([attestedSlot]);
    const [belowSupermajority, supermajority] = siblingSigningBlocks(blockAt(chain, attestedSlot), attestedSlot + 1);
    supermajority.syncAggregate = ssz.altair.SyncAggregate.defaultValue();
    for (let participant = 0; participant < SYNC_COMMITTEE_SIZE; participant++) {
      supermajority.syncAggregate.syncCommitteeBits.set(participant, true);
    }
    const {server} = createServer(null);
    const emit = server["emitter"].emit as ReturnType<typeof vi.fn>;
    setBlockData(server, chain);
    setBlockData(server, new Map([belowSupermajority, supermajority].map((data) => [toRootHex(data.blockRoot), data])));

    await server.updateHead(belowSupermajority.blockRoot, finalizedCheckpoint);
    emit.mockClear();
    await server.updateHead(supermajority.blockRoot, finalizedCheckpoint);

    // Same slots, but supermajority is gained on the finalized header
    expect(emit.mock.calls.map((call) => call[0])).toEqual([routes.events.EventType.lightClientFinalityUpdate]);
  });

  it("replaces the served update with a sibling signing block's aggregate", async () => {
    const attestedSlot = SLOTS_PER_EPOCH + 4;
    const chain = chainOf([attestedSlot]);
    const [first, second] = siblingSigningBlocks(blockAt(chain, attestedSlot), attestedSlot + 1);
    const {server, putBestUpdate} = createServer(null);
    let served: LightClientUpdate | null = null;
    const db = server["db"].bestLightClientUpdate as unknown as {get: unknown};
    db.get = vi.fn(async () => served);
    putBestUpdate.mockImplementation(async (_period: number, update: LightClientUpdate) => {
      served = update;
    });
    setBlockData(server, chain);
    setBlockData(server, new Map([first, second].map((data) => [toRootHex(data.blockRoot), data])));

    await server.updateHead(first.blockRoot, finalizedCheckpoint);
    await server.updateHead(second.blockRoot, finalizedCheckpoint);

    expect(putBestUpdate).toHaveBeenCalledTimes(2);
    if (!served) throw Error("Expected a served update");
    expect(ssz.altair.SyncAggregate.equals((served as LightClientUpdate).syncAggregate, second.syncAggregate)).toBe(
      true
    );
  });

  describe("anchor partway through a period", () => {
    const periodSlots = EPOCHS_PER_SYNC_COMMITTEE_PERIOD * SLOTS_PER_EPOCH;
    const anchorSlot = periodSlots + 100;

    /** A supermajority update of the anchor's period, as served before a restart */
    function servedSupermajorityUpdate(): LightClientUpdate {
      const update = ssz.gloas.LightClientUpdate.defaultValue();
      update.attestedHeader.beacon.slot = anchorSlot - 10;
      update.signatureSlot = anchorSlot - 9;
      for (let i = 0; i < update.syncAggregate.syncCommitteeBits.bitLen; i++) {
        update.syncAggregate.syncCommitteeBits.set(i, true);
      }
      update.nextSyncCommitteeBranch = update.nextSyncCommitteeBranch.map(() => new Uint8Array(32).fill(1));
      return update;
    }

    async function restartAt(participants: number): Promise<{
      server: LightClientServer;
      putBestUpdate: ReturnType<typeof vi.fn>;
      deleteBestUpdate: ReturnType<typeof vi.fn>;
      head: Uint8Array;
    }> {
      const {server, putBestUpdate, deleteBestUpdate} = createServer(servedSupermajorityUpdate());
      const anchorRoot = await initAnchorAt(server, anchorSlot);
      const block = createStubBlock(anchorSlot + 1);
      block.parentRoot = anchorRoot;
      for (let i = 0; i < participants; i++) block.body.syncAggregate.syncCommitteeBits.set(i, true);
      await server.onImportBlock(block, createStubState(), anchorSlot);
      const head = ssz.phase0.BeaconBlockHeader.hashTreeRoot(blockToLightClientHeader(ForkName.gloas, block).beacon);
      return {server, putBestUpdate, deleteBestUpdate, head};
    }

    it("keeps the served update when the first block after a restart has no candidate", async () => {
      const {server, putBestUpdate, deleteBestUpdate, head} = await restartAt(0);

      await server.updateHead(head, finalizedCheckpoint);

      expect(deleteBestUpdate).not.toHaveBeenCalled();
      expect(putBestUpdate).not.toHaveBeenCalled();
    });

    it("keeps the served update when the first block after a restart is a worse candidate", async () => {
      const {server, putBestUpdate, deleteBestUpdate, head} = await restartAt(1);
      expect(server["blockData"].get(toRootHex(head))?.bestUpdateRoot).toBe(toRootHex(head));

      await server.updateHead(head, finalizedCheckpoint);

      expect(deleteBestUpdate).not.toHaveBeenCalled();
      expect(putBestUpdate).not.toHaveBeenCalled();
    });

    it("still stores the first update of the period when nothing is served yet", async () => {
      const {server, putBestUpdate} = createServer(null);
      const anchorRoot = await initAnchorAt(server, anchorSlot);
      const block = createStubBlock(anchorSlot + 1);
      block.parentRoot = anchorRoot;
      block.body.syncAggregate.syncCommitteeBits.set(0, true);
      await server.onImportBlock(block, createStubState(), anchorSlot);
      const head = ssz.phase0.BeaconBlockHeader.hashTreeRoot(blockToLightClientHeader(ForkName.gloas, block).beacon);
      expect(server["blockData"].get(toRootHex(head))?.hasCompleteHistory).toBe(false);

      await server.updateHead(head, finalizedCheckpoint);

      expect(putBestUpdate.mock.calls.map((call) => call[0])).toEqual([1]);
    });

    it("treats an anchor that opens its period as complete", async () => {
      const {server} = createServer(null);
      const genesisRoot = await initAnchorAt(server, 0);
      const periodStartRoot = await initAnchorAt(server, periodSlots);
      const midPeriodRoot = await initAnchorAt(server, anchorSlot);

      expect(server["blockData"].get(toRootHex(genesisRoot))?.hasCompleteHistory).toBe(true);
      expect(server["blockData"].get(toRootHex(periodStartRoot))?.hasCompleteHistory).toBe(true);
      expect(server["blockData"].get(toRootHex(midPeriodRoot))?.hasCompleteHistory).toBe(false);
    });
  });

  it("bounds the cache on import, without updateHead", async () => {
    const {server} = createServer(null);
    const blockSlot = gloasSlot + MAX_CACHED_SLOTS + 16;
    setBlockData(server, chainOf([blockSlot - MAX_CACHED_SLOTS - 1]));

    await server["onImportBlock"](createStubBlock(blockSlot), createStubState(), blockSlot - 1);

    const remaining = [...server["blockData"].values()].map((data) => data.attestedHeader.beacon.slot);
    expect(remaining).toEqual([blockSlot]);
  });

  it("prunes late imports below the last reconciled finalized slot", async () => {
    const {server} = createServer(null);
    const finalizedSlot = gloasSlot + 2 * SLOTS_PER_EPOCH;
    const attestedSlot = finalizedSlot - 5;
    const nextSlot = finalizedSlot + 1;
    const chain = chainOf([attestedSlot - 5, attestedSlot, finalizedSlot]);
    setBlockData(server, chain);
    const finalized = {epoch: finalizedSlot / SLOTS_PER_EPOCH, root: blockAt(chain, finalizedSlot).blockRoot};
    await server.updateHead(finalized.root, finalized);
    await server.onImportBlock(createStubBlock(finalizedSlot - 1), createStubState(), attestedSlot);
    await server.onImportBlock(createStubBlock(nextSlot), createStubState(finalized), finalizedSlot);

    // The attested parent of the finalized block is kept to rebuild its update
    const remaining = [...server["blockData"].values()].map((data) => data.attestedHeader.beacon.slot);
    expect(remaining.sort((a, b) => a - b)).toEqual([attestedSlot, finalizedSlot, nextSlot]);
  });

  it("removes the served update when the complete canonical branch has none", async () => {
    const {server, deleteBestUpdate} = createServer(ssz.gloas.LightClientUpdate.defaultValue());
    setBlockData(server, chainOf([gloasSlot, gloasSlot + 1], {withBestUpdate: false}));

    await server.updateHead(blockAt(chainOf([gloasSlot, gloasSlot + 1]), gloasSlot + 1).blockRoot, finalizedCheckpoint);

    expect(deleteBestUpdate).toHaveBeenCalledTimes(1);
  });

  it("keeps the served update when its history was pruned by the stalled finality bound", async () => {
    const {server, deleteBestUpdate} = createServer(ssz.gloas.LightClientUpdate.defaultValue());
    const chain = chainOf([gloasSlot, gloasSlot + 1], {withBestUpdate: false, hasCompleteHistory: false});
    setBlockData(server, chain);

    await server.updateHead(blockAt(chain, gloasSlot + 1).blockRoot, finalizedCheckpoint);

    expect(deleteBestUpdate).not.toHaveBeenCalled();
  });

  it("rebuilds a best update signed below the finalized slot", async () => {
    const {server, putBestUpdate} = createServer(ssz.gloas.LightClientUpdate.defaultValue());
    const chain = chainOf([gloasSlot, gloasSlot + 1, gloasSlot + 2, gloasSlot + 3]);
    // The block at gloasSlot + 1 is still the period's best update for the head
    const bestRoot = toRootHex(blockAt(chain, gloasSlot + 1).blockRoot);
    blockAt(chain, gloasSlot + 2).bestUpdateRoot = bestRoot;
    blockAt(chain, gloasSlot + 3).bestUpdateRoot = bestRoot;
    setBlockData(server, chain);

    await server.updateHead(blockAt(chain, gloasSlot + 3).blockRoot, {
      epoch: 0,
      root: blockAt(chain, gloasSlot + 2).blockRoot,
    });

    // The signing block and its attested parent are below finality, so they must survive pruning
    expect(putBestUpdate).toHaveBeenCalledTimes(1);
    const update = putBestUpdate.mock.calls[0][1] as LightClientUpdate;
    expect(update.signatureSlot).toBe(gloasSlot + 1);
    expect(update.attestedHeader.beacon.slot).toBe(gloasSlot);
  });

  it.each(["collection first", "head first"])(
    "reconciles the previous period on a reorg that advances finality (%s)",
    async (order) => {
      const periodEpochs = EPOCHS_PER_SYNC_COMMITTEE_PERIOD;
      const periodSlots = periodEpochs * SLOTS_PER_EPOCH;
      const headSlot = 2 * periodSlots + 2 * SLOTS_PER_EPOCH + 1;
      const {db, close} = await startIsolatedTmpBeaconDb(config);
      try {
        const server = new LightClientServer(
          {},
          {
            config,
            db,
            clock: {currentSlot: headSlot} as never,
            metrics: null,
            emitter: {emit: vi.fn()} as never,
            logger: testLogger(),
            signal: new AbortController().signal,
          }
        );
        const commonRoot = await initAnchorAt(server, periodSlots);
        const previousFinalized = {epoch: periodEpochs, root: commonRoot};

        async function collectBranch(proposerIndex: number, participants: number): Promise<Uint8Array> {
          const attested = createStubBlock(periodSlots + 1);
          attested.parentRoot = commonRoot;
          attested.proposerIndex = proposerIndex;
          await server.onImportBlock(attested, createStubState(previousFinalized), periodSlots);

          const signing = createStubBlock(periodSlots + 2);
          signing.parentRoot = ssz.gloas.BeaconBlock.hashTreeRoot(attested);
          for (let bit = 0; bit < participants; bit++) {
            signing.body.syncAggregate.syncCommitteeBits.set(bit, true);
          }
          await server.onImportBlock(signing, createStubState(previousFinalized), attested.slot);
          return ssz.gloas.BeaconBlock.hashTreeRoot(signing);
        }

        const oldHead = await collectBranch(1, 2);
        await server.updateHead(oldHead, previousFinalized);
        expect((await server.getUpdate(1)).attestedHeader.beacon.proposerIndex).toBe(1);

        const nextCheckpoint = createStubBlock(2 * periodSlots);
        nextCheckpoint.parentRoot = await collectBranch(2, 1);
        await server.onImportBlock(nextCheckpoint, createStubState(previousFinalized), periodSlots + 2);
        const finalized = {
          epoch: 2 * periodEpochs,
          root: ssz.gloas.BeaconBlock.hashTreeRoot(nextCheckpoint),
        };
        const newHead = createStubBlock(headSlot);
        newHead.parentRoot = finalized.root;
        const newHeadRoot = ssz.gloas.BeaconBlock.hashTreeRoot(newHead);
        if (order === "head first") {
          await server.updateHead(newHeadRoot, finalized);
        }
        await server.onImportBlock(newHead, createStubState(finalized), nextCheckpoint.slot);
        if (order === "collection first") {
          await server.updateHead(newHeadRoot, finalized);
        }

        expect((await server.getUpdate(1)).attestedHeader.beacon.proposerIndex).toBe(2);
      } finally {
        await close();
      }
    }
  );

  it("defers a head whose block was not collected yet", async () => {
    const {server, deleteBestUpdate} = createServer(ssz.gloas.LightClientUpdate.defaultValue());
    const unknownRoot = new Uint8Array(32).fill(0xee);

    await server.updateHead(unknownRoot, finalizedCheckpoint);

    expect(server["pendingHead"]?.blockRootHex).toBe(toRootHex(unknownRoot));
    expect(deleteBestUpdate).not.toHaveBeenCalled();
  });

  it("only pushes the latest updates when they change", async () => {
    const emit = vi.fn();
    const {server: dbServer} = createServerForFinalityTest();
    const server = new LightClientServer(
      {},
      {
        config,
        db: dbServer["db"],
        clock: {currentSlot: gloasSlot + 2} as never,
        metrics: null,
        emitter: {emit} as never,
        logger: {debug: vi.fn(), error: vi.fn()} as never,
        signal: new AbortController().signal,
      }
    );
    const chain = chainOf([gloasSlot, gloasSlot + 1, gloasSlot + 2]);
    for (const slot of [gloasSlot + 1, gloasSlot + 2]) {
      blockAt(chain, slot).latestSignatureSlot = gloasSlot + 1;
    }
    setBlockData(server, chain);

    await server.updateHead(blockAt(chain, gloasSlot + 1).blockRoot, finalizedCheckpoint);
    await server.updateHead(blockAt(chain, gloasSlot + 2).blockRoot, finalizedCheckpoint);

    // Genesis finality is provable, so the first head pushes both updates and the second pushes nothing
    expect(emit.mock.calls.map((call) => call[0])).toEqual([
      routes.events.EventType.lightClientOptimisticUpdate,
      routes.events.EventType.lightClientFinalityUpdate,
    ]);
  });

  it("serves the optimistic update without the next sync committee", async () => {
    const chain = chainOf([gloasSlot, gloasSlot + 1]);
    const {server} = createServer(null);
    const db = server["db"] as unknown as {syncCommittee: {get: unknown}; syncCommitteeWitness: {get: unknown}};
    db.syncCommittee.get = vi.fn(async () => null);
    db.syncCommitteeWitness.get = vi.fn(async () => null);
    setBlockData(server, chain);

    await server.updateHead(blockAt(chain, gloasSlot + 1).blockRoot, finalizedCheckpoint);

    expect(server.getOptimisticUpdate()?.attestedHeader.beacon.slot).toBe(gloasSlot);
    expect(server.getOptimisticUpdate()?.signatureSlot).toBe(gloasSlot + 1);
  });

  it("clears the latest updates when the new head cannot derive them", async () => {
    const served = chainOf([gloasSlot, gloasSlot + 1], {tag: 1});
    const {server} = createServer(null);
    setBlockData(server, served);
    await server.updateHead(blockAt(served, gloasSlot + 1).blockRoot, finalizedCheckpoint);
    expect(server.getOptimisticUpdate()).not.toBeNull();

    // A head whose signing block is cached but whose attested parent is not
    const orphan = createBlockData(gloasSlot + 5);
    orphan.attestedHeader.beacon.parentRoot = new Uint8Array(32).fill(0x77);
    orphan.parentRootHex = toRootHex(orphan.attestedHeader.beacon.parentRoot);
    orphan.blockRoot = ssz.phase0.BeaconBlockHeader.hashTreeRoot(orphan.attestedHeader.beacon);
    orphan.latestSignatureSlot = gloasSlot + 5;
    server["blockData"].set(toRootHex(orphan.blockRoot), orphan);
    await server.updateHead(orphan.blockRoot, finalizedCheckpoint);

    expect(server.getOptimisticUpdate()).toBeNull();
    expect(server.getFinalityUpdate()).toBeNull();
  });

  it("reports stored best updates in metrics", async () => {
    const chain = chainOf([SLOTS_PER_EPOCH + 4, SLOTS_PER_EPOCH + 5]);
    const onSyncAggregate = {inc: vi.fn()};
    const highestSlot = {set: vi.fn(), addCollect: vi.fn()};
    const metrics = {
      lightclientServer: {
        onSyncAggregate,
        highestSlot,
        updateNotBetter: {inc: vi.fn()},
        staleLightClientUpdates: {inc: vi.fn()},
      },
    };
    const {server: dbServer} = createServer(null);
    const server = new LightClientServer(
      {},
      {
        config,
        db: dbServer["db"],
        clock: {} as never,
        metrics: metrics as never,
        emitter: {emit: vi.fn()} as never,
        logger: {debug: vi.fn(), error: vi.fn()} as never,
        signal: new AbortController().signal,
      }
    );
    setBlockData(server, chain);

    await server.updateHead(blockAt(chain, SLOTS_PER_EPOCH + 5).blockRoot, finalizedCheckpoint);

    // The fixtures carry a zero finality branch, which `is_better_update` treats as no finality
    expect(onSyncAggregate.inc).toHaveBeenCalledWith({event: "store_nonfinalized_update"});
    expect(highestSlot.set).toHaveBeenCalledWith({item: "best_nonfinalized_update"}, SLOTS_PER_EPOCH + 4);
  });

  it("serves latest updates when the attested block is in the previous period", async () => {
    const periodSlots = EPOCHS_PER_SYNC_COMMITTEE_PERIOD * SLOTS_PER_EPOCH;
    // Attested at the last slot of period 1, signed at the first slot of period 2
    const chain = chainOf([2 * periodSlots - 1, 2 * periodSlots]);
    const {server} = createServer(null);
    setBlockData(server, chain);

    await server.updateHead(blockAt(chain, 2 * periodSlots).blockRoot, finalizedCheckpoint);

    expect(server.getOptimisticUpdate()?.attestedHeader.beacon.slot).toBe(2 * periodSlots - 1);
    expect(server.getOptimisticUpdate()?.signatureSlot).toBe(2 * periodSlots);
    expect(server.getFinalityUpdate()?.signatureSlot).toBe(2 * periodSlots);
  });

  it("bounds non-finalized data to four sync periods below the head", async () => {
    const {server} = createServer(null);
    const headSlot = gloasSlot + MAX_CACHED_SLOTS + 16;
    setBlockData(
      server,
      chainOf([headSlot - MAX_CACHED_SLOTS - 1, headSlot - MAX_CACHED_SLOTS, headSlot], {withBestUpdate: false})
    );

    await server.updateHead(
      blockAt(chainOf([headSlot - MAX_CACHED_SLOTS - 1, headSlot - MAX_CACHED_SLOTS, headSlot]), headSlot).blockRoot,
      finalizedCheckpoint
    );

    const remaining = [...server["blockData"].values()].map((data) => data.attestedHeader.beacon.slot);
    expect(remaining.sort((a, b) => a - b)).toEqual([headSlot - MAX_CACHED_SLOTS, headSlot]);
  });
});

/**
 * Two signing blocks at `slot` with `parent` as parent, differing only by their aggregate, each the
 * best update candidate of its own branch.
 */
function siblingSigningBlocks(parent: BlockLightClientCache, slot: number): BlockLightClientCache[] {
  return [0, 1].map((participant) => {
    const data = createBlockData(slot);
    data.attestedHeader.beacon.parentRoot = parent.blockRoot;
    data.parentRootHex = toRootHex(parent.blockRoot);
    data.attestedHeader.beacon.proposerIndex = participant + 1;
    data.syncAggregate = ssz.altair.SyncAggregate.defaultValue();
    data.syncAggregate.syncCommitteeBits.set(participant, true);
    data.blockRoot = ssz.phase0.BeaconBlockHeader.hashTreeRoot(data.attestedHeader.beacon);
    data.bestUpdateRoot = toRootHex(data.blockRoot);
    data.latestSignatureSlot = slot;
    return data;
  });
}

/** Register an anchor at `slot` through `initAnchor` and return its block root. */
async function initAnchorAt(server: LightClientServer, slot: number): Promise<Uint8Array> {
  const header = createBlockData(slot).attestedHeader;
  const root = ssz.phase0.BeaconBlockHeader.hashTreeRoot(header.beacon);
  await server.initAnchor(root, header, extractAnchorData(createStubState()));
  return root;
}

/**
 * Import a chain of stub blocks through `onImportBlock`. Each block's parent is the previous one,
 * except the first, whose parent was never collected. Returns the block roots.
 */
async function importChain(
  server: LightClientServer,
  blocks: {slot: number; parentBlockSlot?: number}[]
): Promise<Uint8Array[]> {
  const roots: Uint8Array[] = [];
  let parentRoot: Uint8Array = new Uint8Array(32).fill(0x55);
  let parentSlot = 0;
  for (const {slot, parentBlockSlot} of blocks) {
    const block = createStubBlock(slot);
    block.parentRoot = parentRoot;
    await server.onImportBlock(block, createStubState(), parentBlockSlot ?? parentSlot);
    const root = ssz.phase0.BeaconBlockHeader.hashTreeRoot(blockToLightClientHeader(ForkName.gloas, block).beacon);
    roots.push(root);
    parentRoot = root;
    parentSlot = slot;
  }
  return roots;
}

function createStubBlock(slot: number): gloas.BeaconBlock {
  const block = ssz.gloas.BeaconBlock.defaultValue();
  block.slot = slot;
  return block;
}

function createStubState(
  finalizedCheckpoint: {epoch: number; root: Uint8Array} = {epoch: 0, root: new Uint8Array(32)}
): IBeaconStateViewAltair {
  return {
    currentSyncCommittee: ssz.altair.SyncCommittee.defaultValue(),
    nextSyncCommittee: ssz.altair.SyncCommittee.defaultValue(),
    finalizedCheckpoint,
    getSyncCommitteesWitness: () => ({
      witness: [],
      currentSyncCommitteeRoot: new Uint8Array(32).fill(0xaa),
      nextSyncCommitteeRoot: new Uint8Array(32).fill(0xbb),
      currentSyncCommitteeBranch: zeroBranch(CURRENT_SYNC_COMMITTEE_DEPTH_GLOAS),
      nextSyncCommitteeBranch: zeroBranch(NEXT_SYNC_COMMITTEE_DEPTH_GLOAS),
    }),
    getFinalizedRootProof: () => zeroBranch(FINALIZED_ROOT_DEPTH_GLOAS),
  } as unknown as IBeaconStateViewAltair;
}

function createBlockData(slot: number): BlockLightClientCache {
  const attestedHeader = ssz.gloas.LightClientHeader.defaultValue();
  attestedHeader.beacon.slot = slot;
  return {
    attestedHeader,
    blockRoot: new Uint8Array(32),
    parentRootHex: toRootHex(attestedHeader.beacon.parentRoot),
    nextSyncCommitteeRoot: new Uint8Array(32).fill(0xbb),
    nextSyncCommitteeBranch: zeroBranch(NEXT_SYNC_COMMITTEE_DEPTH_GLOAS),
    syncAggregate: ssz.altair.SyncAggregate.defaultValue(),
    signatureSlot: slot,
    bestUpdateRoot: null,
    bestUpdateSummary: null,
    latestSignatureSlot: slot,
    finalizedCheckpoint: {epoch: 0, root: new Uint8Array(32)},
    finalityBranch: zeroBranch(FINALIZED_ROOT_DEPTH_GLOAS),
    hasCompleteHistory: true,
  };
}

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

function createServerForFinalityTest(): {server: LightClientServer} {
  const db = {
    bestLightClientUpdate: {get: vi.fn(async () => null), put: vi.fn(async () => undefined)},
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
  return {server};
}
