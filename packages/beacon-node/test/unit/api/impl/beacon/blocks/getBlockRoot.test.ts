import {beforeEach, describe, expect, it, vi} from "vitest";
import {ExecutionStatus, PayloadStatus} from "@lodestar/fork-choice";
import {SLOTS_PER_HISTORICAL_ROOT} from "@lodestar/params";
import {toRootHex} from "@lodestar/utils";
import {getBeaconBlockApi} from "../../../../../../src/api/impl/beacon/blocks/index.js";
import {defaultApiOptions} from "../../../../../../src/api/options.js";
import {ApiTestModules, getApiTestModules} from "../../../../../utils/api.js";
import {generateProtoBlock, generateSignedBlockAtSlot} from "../../../../../utils/typeGenerator.js";

describe("getBlockRoot", () => {
  const headRoot = `0x${"aa".repeat(32)}`;
  const slotZeroRoot = Buffer.alloc(32, 0x11);
  let modules: ApiTestModules;
  let api: ReturnType<typeof getBeaconBlockApi>;

  function getRootHex(res: Awaited<ReturnType<typeof api.getBlockRoot>>): string {
    if (res.data instanceof Uint8Array) {
      throw Error("Expected root response object");
    }
    return toRootHex(res.data.root);
  }

  beforeEach(() => {
    modules = getApiTestModules();
    api = getBeaconBlockApi(defaultApiOptions, modules);
    modules.forkChoice.getHead.mockReturnValue(generateProtoBlock({slot: 10, blockRoot: headRoot}));
    modules.forkChoice.getFinalizedCheckpoint.mockReturnValue({
      epoch: 0,
      root: new Uint8Array(32),
      rootHex: `0x${"00".repeat(32)}`,
    });
    modules.forkChoice.getFinalizedBlock.mockReturnValue(generateProtoBlock({slot: 8}));
    modules.chain.getHeadState.mockReturnValue({
      slot: 10,
      getBlockRootAtSlot: vi.fn((slot: number) => (slot === 0 ? slotZeroRoot : Buffer.alloc(32, slot))),
    } as never);
  });

  it("returns the head root for the head id and for the head slot", async () => {
    expect(getRootHex(await api.getBlockRoot({blockId: "head"}))).toBe(headRoot);
    expect(getRootHex(await api.getBlockRoot({blockId: 10}))).toBe(headRoot);
    expect(modules.chain.getBlockByRoot).not.toHaveBeenCalled();
  });

  it("reports the status of the payload the head block builds on, not of a FULL head", async () => {
    modules.forkChoice.getHead.mockReturnValue(
      generateProtoBlock({
        slot: 10,
        blockRoot: headRoot,
        payloadStatus: PayloadStatus.FULL,
        executionStatus: ExecutionStatus.Syncing,
      })
    );
    modules.forkChoice.getBlockHexDefaultStatus.mockReturnValue(
      generateProtoBlock({
        slot: 10,
        blockRoot: headRoot,
        payloadStatus: PayloadStatus.PENDING,
        executionStatus: ExecutionStatus.Valid,
      })
    );

    for (const blockId of ["head", 10, 3] as const) {
      const res = await api.getBlockRoot({blockId});
      expect(res.meta.executionOptimistic, `blockId ${blockId}`).toBe(false);
    }
    expect(modules.forkChoice.getBlockHexDefaultStatus).toHaveBeenCalledWith(headRoot);
  });

  it("reads a recent slot from the head state", async () => {
    const recentRoot = Buffer.alloc(32, 0x22);
    vi.mocked(modules.chain.getHeadState().getBlockRootAtSlot).mockImplementation((slot) =>
      slot === 3 ? recentRoot : Buffer.alloc(32, slot)
    );

    const res = await api.getBlockRoot({blockId: 3});

    expect(modules.chain.getHeadState().getBlockRootAtSlot).toHaveBeenCalledWith(3);
    expect(getRootHex(res)).toBe(toRootHex(recentRoot));
    expect(res.meta.finalized).toBe(true);
    expect(modules.chain.getBlockByRoot).not.toHaveBeenCalled();
  });

  it("returns 404 for an empty slot instead of the root of the previous block", async () => {
    // block_roots repeats the root of the previous block for an empty slot
    vi.mocked(modules.chain.getHeadState().getBlockRootAtSlot).mockImplementation((slot) =>
      Buffer.alloc(32, slot === 3 ? 2 : slot)
    );

    await expect(api.getBlockRoot({blockId: 3})).rejects.toMatchObject({statusCode: 404});
  });

  it("reports a recent slot as finalized only up to the finalized block", async () => {
    // Slot 3 is in the finalized epoch but after the finalized block
    modules.forkChoice.getFinalizedBlock.mockReturnValue(generateProtoBlock({slot: 2}));

    expect((await api.getBlockRoot({blockId: 2})).meta.finalized).toBe(true);
    expect((await api.getBlockRoot({blockId: 3})).meta.finalized).toBe(false);
  });

  it("serves a block root id that parseInt would read as a recent slot", async () => {
    const blockId = `0x${"00".repeat(31)}05`;
    const block = generateSignedBlockAtSlot(4);
    modules.chain.getBlockByRoot.mockResolvedValue({block, executionOptimistic: false, finalized: false});

    const res = await api.getBlockRoot({blockId});

    expect(modules.chain.getBlockByRoot).toHaveBeenCalledWith(blockId);
    expect(getRootHex(res)).toBe(
      toRootHex(modules.config.getForkTypes(block.message.slot).BeaconBlock.hashTreeRoot(block.message))
    );
  });

  it("serves a block root id while the head is inside the historical root window", async () => {
    const blockId = `0x${"ab".repeat(32)}`;
    const block = generateSignedBlockAtSlot(4);
    modules.chain.getBlockByRoot.mockResolvedValue({block, executionOptimistic: false, finalized: false});

    const res = await api.getBlockRoot({blockId});

    expect(modules.chain.getBlockByRoot).toHaveBeenCalledWith(blockId);
    expect(getRootHex(res)).toBe(
      toRootHex(modules.config.getForkTypes(block.message.slot).BeaconBlock.hashTreeRoot(block.message))
    );
    expect(getRootHex(res)).not.toBe(toRootHex(slotZeroRoot));
  });

  it("uses the slow path if the previous slot is outside the window of a head state ahead of the head block", async () => {
    // A checkpoint state dialed forward past the head block no longer holds the root of the oldest slot of the head
    const headSlot = 10 + SLOTS_PER_HISTORICAL_ROOT;
    modules.forkChoice.getHead.mockReturnValue(generateProtoBlock({slot: headSlot, blockRoot: headRoot}));
    modules.chain.getHeadState.mockReturnValue({slot: headSlot + 1, getBlockRootAtSlot: vi.fn()} as never);
    const block = generateSignedBlockAtSlot(11);
    modules.chain.getCanonicalBlockAtSlot.mockResolvedValue({block, executionOptimistic: false, finalized: true});

    await api.getBlockRoot({blockId: 11});

    expect(modules.chain.getHeadState().getBlockRootAtSlot).not.toHaveBeenCalled();
    expect(modules.chain.getCanonicalBlockAtSlot).toHaveBeenCalledWith(11);
  });

  it("loads a slot older than the historical root window from the block archive", async () => {
    const slot = 10 + SLOTS_PER_HISTORICAL_ROOT;
    modules.forkChoice.getHead.mockReturnValue(generateProtoBlock({slot, blockRoot: headRoot}));
    modules.chain.getHeadState.mockReturnValue({slot, getBlockRootAtSlot: vi.fn()} as never);
    const block = generateSignedBlockAtSlot(1);
    modules.chain.getCanonicalBlockAtSlot.mockResolvedValue({block, executionOptimistic: true, finalized: true});

    const res = await api.getBlockRoot({blockId: 1});

    expect(modules.chain.getCanonicalBlockAtSlot).toHaveBeenCalledWith(1);
    expect(res.meta).toEqual({executionOptimistic: true, finalized: true});
  });

  it.each(["9007199254740992", "18446744073709551615", "36893488147419103232", "-1", "3.5", "3abc"])(
    "rejects invalid or out-of-range numeric block id %s with 400",
    async (blockId) => {
      await expect(api.getBlockRoot({blockId})).rejects.toMatchObject({statusCode: 400});
      expect(modules.chain.getCanonicalBlockAtSlot).not.toHaveBeenCalled();
    }
  );
});
