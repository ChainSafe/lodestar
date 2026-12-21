import {beforeEach, describe, expect, it, vi} from "vitest";
import {createChainForkConfig} from "@lodestar/config";
import {config as configDef} from "@lodestar/config/default";
import {ExecutionStatus, PayloadStatus} from "@lodestar/fork-choice";
import {NUMBER_OF_COLUMNS, SLOTS_PER_EPOCH} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {getBeaconBlockApi} from "../../../../../../src/api/impl/beacon/blocks/index.js";
import {getDebugApi} from "../../../../../../src/api/impl/debug/index.js";
import {defaultApiOptions} from "../../../../../../src/api/options.js";
import {ApiTestModules, getApiTestModules} from "../../../../../utils/api.js";
import {generateProtoBlock, generateSignedExecutionPayloadEnvelope} from "../../../../../utils/typeGenerator.js";

describe("Gloas execution payload responses", () => {
  const config = createChainForkConfig({
    ...configDef,
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 0,
    ELECTRA_FORK_EPOCH: 0,
    FULU_FORK_EPOCH: 0,
    GLOAS_FORK_EPOCH: 0,
  });
  const block = ssz.gloas.SignedBeaconBlock.defaultValue();
  block.message.slot = SLOTS_PER_EPOCH;
  block.message.body.signedExecutionPayloadBid.message.blobKzgCommitments = [ssz.deneb.KZGCommitment.defaultValue()];
  const root = ssz.gloas.BeaconBlock.hashTreeRoot(block.message);
  const blockId = toRootHex(root);
  const sidecar = {
    ...ssz.gloas.DataColumnSidecar.defaultValue(),
    beaconBlockRoot: root,
    slot: block.message.slot,
    column: [ssz.fulu.Cell.defaultValue()],
    kzgProofs: [ssz.deneb.KZGProof.defaultValue()],
  };
  const envelope = generateSignedExecutionPayloadEnvelope(block.message.slot);
  envelope.message.beaconBlockRoot = root;
  let modules: ApiTestModules;

  beforeEach(() => {
    modules = getApiTestModules({config});
    modules.chain.getBlockByRoot.mockResolvedValue({block, executionOptimistic: false, finalized: true});
    modules.chain.getDataColumnSidecars = vi.fn().mockResolvedValue([sidecar]);
    modules.chain.getExecutionPayloadEnvelope = vi.fn().mockResolvedValue(envelope);
    modules.forkChoice.getBlockHex.mockReturnValue(null);
    modules.forkChoice.getFinalizedCheckpoint.mockReturnValue({epoch: 1, root, rootHex: blockId});
  });

  it("reports cached sidecars as optimistic before the finalized checkpoint block's envelope is imported", async () => {
    const res = await getDebugApi(modules).getDebugDataColumnSidecars({blockId});

    expect(res.data).toEqual([sidecar]);
    expect(res.meta).toMatchObject({executionOptimistic: true, finalized: false});
  });

  it("returns 404 for an envelope awaiting import at the finalized checkpoint", async () => {
    const api = getBeaconBlockApi(defaultApiOptions, modules);

    await expect(api.getSignedExecutionPayloadEnvelope({blockId})).rejects.toMatchObject({statusCode: 404});
  });

  it.each([
    {executionStatus: ExecutionStatus.Syncing, executionOptimistic: true},
    {executionStatus: ExecutionStatus.Valid, executionOptimistic: false},
  ])("reports the finalized checkpoint's $executionStatus FULL payload status", async (meta) => {
    modules.forkChoice.getBlockHex.mockReturnValue(
      generateProtoBlock({
        blockRoot: blockId,
        slot: block.message.slot,
        payloadStatus: PayloadStatus.FULL,
        executionStatus: meta.executionStatus,
      })
    );

    const sidecars = await getDebugApi(modules).getDebugDataColumnSidecars({blockId});
    const payload = await getBeaconBlockApi(defaultApiOptions, modules).getSignedExecutionPayloadEnvelope({blockId});

    expect(sidecars.meta).toMatchObject({executionOptimistic: meta.executionOptimistic, finalized: false});
    expect(payload.meta).toMatchObject({executionOptimistic: meta.executionOptimistic, finalized: false});
  });

  it("serves archived envelopes and sidecars after fork choice prunes their FULL node", async () => {
    const finalizedRoot = new Uint8Array(32).fill(1);
    modules.forkChoice.getFinalizedCheckpoint.mockReturnValue({
      epoch: 2,
      root: finalizedRoot,
      rootHex: toRootHex(finalizedRoot),
    });

    const sidecars = await getDebugApi(modules).getDebugDataColumnSidecars({blockId});
    const payload = await getBeaconBlockApi(defaultApiOptions, modules).getSignedExecutionPayloadEnvelope({blockId});

    expect(sidecars.data).toEqual([sidecar]);
    expect(sidecars.meta).toMatchObject({executionOptimistic: false, finalized: true});
    expect(payload.data).toBe(envelope);
    expect(payload.meta).toMatchObject({executionOptimistic: false, finalized: true});
  });

  describe("a finalized ancestor that is not archived yet", () => {
    beforeEach(() => {
      const finalizedRoot = new Uint8Array(32).fill(1);
      modules.forkChoice.getFinalizedCheckpoint.mockReturnValue({
        epoch: 2,
        root: finalizedRoot,
        rootHex: toRootHex(finalizedRoot),
      });
      modules.chain.getCanonicalBlockAtSlot.mockResolvedValue({block, executionOptimistic: false, finalized: true});
      Object.defineProperty(modules.chain, "custodyConfig", {value: {targetCustodyGroupCount: NUMBER_OF_COLUMNS}});
    });

    it.each([
      ["root", blockId],
      ["slot", String(block.message.slot)],
    ])("returns 404 by %s for a FULL envelope the canonical chain built EMPTY on", async (_, id) => {
      modules.forkChoice.getCanonicalBlockAtSlot.mockReturnValue(
        generateProtoBlock({blockRoot: blockId, slot: block.message.slot, payloadStatus: PayloadStatus.EMPTY})
      );
      const api = getBeaconBlockApi(defaultApiOptions, modules);

      await expect(api.getSignedExecutionPayloadEnvelope({blockId: id})).rejects.toMatchObject({statusCode: 404});
    });

    it("serves the envelope the canonical chain built FULL on", async () => {
      modules.forkChoice.getCanonicalBlockAtSlot.mockReturnValue(
        generateProtoBlock({blockRoot: blockId, slot: block.message.slot, payloadStatus: PayloadStatus.FULL})
      );

      const payload = await getBeaconBlockApi(defaultApiOptions, modules).getSignedExecutionPayloadEnvelope({
        blockId: String(block.message.slot),
      });

      expect(payload.data).toBe(envelope);
      expect(payload.meta).toMatchObject({executionOptimistic: false, finalized: true});
    });

    it.each([
      ["root", blockId],
      ["slot", String(block.message.slot)],
    ])("returns 404 by %s for blobs and columns of an orphaned payload", async (_, id) => {
      modules.forkChoice.getCanonicalBlockAtSlot.mockReturnValue(
        generateProtoBlock({blockRoot: blockId, slot: block.message.slot, payloadStatus: PayloadStatus.EMPTY})
      );

      await expect(getBeaconBlockApi(defaultApiOptions, modules).getBlobs({blockId: id})).rejects.toMatchObject({
        statusCode: 404,
      });
      await expect(getDebugApi(modules).getDebugDataColumnSidecars({blockId: id})).rejects.toMatchObject({
        statusCode: 404,
      });
      expect(modules.chain.getDataColumnSidecars).not.toHaveBeenCalled();
    });

    it("serves blobs and columns of a payload the canonical chain built FULL on", async () => {
      modules.forkChoice.getCanonicalBlockAtSlot.mockReturnValue(
        generateProtoBlock({blockRoot: blockId, slot: block.message.slot, payloadStatus: PayloadStatus.FULL})
      );
      const sidecars = Array.from({length: NUMBER_OF_COLUMNS}, (_, index) => ({...sidecar, index}));
      modules.chain.getDataColumnSidecars = vi.fn().mockResolvedValue(sidecars);
      const id = String(block.message.slot);

      const blobs = await getBeaconBlockApi(defaultApiOptions, modules).getBlobs({blockId: id});
      const columns = await getDebugApi(modules).getDebugDataColumnSidecars({blockId: id});

      expect(blobs.data).toHaveLength(1);
      expect(blobs.meta).toMatchObject({executionOptimistic: false, finalized: true});
      expect(columns.data).toEqual(sidecars);
      expect(columns.meta).toMatchObject({executionOptimistic: false, finalized: true});
    });

    it("reports a retained FULL payload that is still syncing as optimistic by slot", async () => {
      modules.forkChoice.getCanonicalBlockAtSlot.mockReturnValue(
        generateProtoBlock({
          blockRoot: blockId,
          slot: block.message.slot,
          payloadStatus: PayloadStatus.FULL,
          executionStatus: ExecutionStatus.Syncing,
        })
      );
      const sidecars = Array.from({length: NUMBER_OF_COLUMNS}, (_, index) => ({...sidecar, index}));
      modules.chain.getDataColumnSidecars = vi.fn().mockResolvedValue(sidecars);
      const id = String(block.message.slot);
      const api = getBeaconBlockApi(defaultApiOptions, modules);

      const payload = await api.getSignedExecutionPayloadEnvelope({blockId: id});
      const blobs = await api.getBlobs({blockId: id});
      const columns = await getDebugApi(modules).getDebugDataColumnSidecars({blockId: id});

      expect(payload.meta).toMatchObject({executionOptimistic: true, finalized: true});
      expect(blobs.meta).toMatchObject({executionOptimistic: true, finalized: true});
      expect(columns.meta).toMatchObject({executionOptimistic: true, finalized: true});
    });

    it("serves no blobs or columns for an orphaned payload without commitments", async () => {
      const emptyBlock = ssz.gloas.SignedBeaconBlock.defaultValue();
      emptyBlock.message.slot = block.message.slot;
      const emptyBlockId = toRootHex(ssz.gloas.BeaconBlock.hashTreeRoot(emptyBlock.message));
      modules.chain.getCanonicalBlockAtSlot.mockResolvedValue({
        block: emptyBlock,
        executionOptimistic: false,
        finalized: true,
      });
      modules.forkChoice.getCanonicalBlockAtSlot.mockReturnValue(
        generateProtoBlock({blockRoot: emptyBlockId, slot: block.message.slot, payloadStatus: PayloadStatus.EMPTY})
      );
      const id = String(block.message.slot);
      const api = getBeaconBlockApi(defaultApiOptions, modules);

      const blobs = await api.getBlobs({blockId: id});
      const columns = await getDebugApi(modules).getDebugDataColumnSidecars({blockId: id});

      expect(blobs.data).toEqual([]);
      expect(blobs.meta).toMatchObject({executionOptimistic: false, finalized: true});
      expect(columns.data).toEqual([]);
      expect(columns.meta).toMatchObject({executionOptimistic: false, finalized: true});
      await expect(api.getSignedExecutionPayloadEnvelope({blockId: id})).rejects.toMatchObject({statusCode: 404});
    });
  });
});

describe("payload endpoint finalized metadata", () => {
  const gloasConfig = createChainForkConfig({
    ...configDef,
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 0,
    ELECTRA_FORK_EPOCH: 0,
    FULU_FORK_EPOCH: 0,
    GLOAS_FORK_EPOCH: 0,
  });
  const fuluConfig = createChainForkConfig({
    ...configDef,
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 0,
    ELECTRA_FORK_EPOCH: 0,
    FULU_FORK_EPOCH: 0,
  });
  const otherRoot = new Uint8Array(32).fill(1);

  function setup(fork: "gloas" | "fulu", finalized: boolean, checkpointIsBlock: boolean) {
    const gloasBlock = ssz.gloas.SignedBeaconBlock.defaultValue();
    const fuluBlock = ssz.fulu.SignedBeaconBlock.defaultValue();
    gloasBlock.message.slot = SLOTS_PER_EPOCH;
    fuluBlock.message.slot = SLOTS_PER_EPOCH;
    const block = fork === "gloas" ? gloasBlock : fuluBlock;
    const root =
      fork === "gloas"
        ? ssz.gloas.BeaconBlock.hashTreeRoot(gloasBlock.message)
        : ssz.fulu.BeaconBlock.hashTreeRoot(fuluBlock.message);
    const modules = getApiTestModules({config: fork === "gloas" ? gloasConfig : fuluConfig});
    Object.defineProperty(modules.chain, "custodyConfig", {value: {targetCustodyGroupCount: 128}});
    modules.chain.getBlockByRoot.mockResolvedValue({block, executionOptimistic: false, finalized});
    modules.forkChoice.getBlockHex.mockReturnValue(null);
    const checkpointRoot = checkpointIsBlock ? root : otherRoot;
    modules.forkChoice.getFinalizedCheckpoint.mockReturnValue({
      epoch: 1,
      root: checkpointRoot,
      rootHex: toRootHex(checkpointRoot),
    });
    return {modules, blockId: toRootHex(root)};
  }

  it.each([
    {name: "gloas finalized checkpoint block", fork: "gloas" as const, finalized: true, checkpoint: true, want: false},
    {name: "gloas strict finalized ancestor", fork: "gloas" as const, finalized: true, checkpoint: false, want: true},
    {name: "gloas non-finalized block", fork: "gloas" as const, finalized: false, checkpoint: false, want: false},
    {name: "fulu finalized checkpoint block", fork: "fulu" as const, finalized: true, checkpoint: true, want: true},
    {name: "fulu strict finalized ancestor", fork: "fulu" as const, finalized: true, checkpoint: false, want: true},
    {name: "fulu non-finalized block", fork: "fulu" as const, finalized: false, checkpoint: false, want: false},
  ])("getBlobs and getDebugDataColumnSidecars report finalized=$want for $name", async (c) => {
    const {modules, blockId} = setup(c.fork, c.finalized, c.checkpoint);

    const blobs = await getBeaconBlockApi(defaultApiOptions, modules).getBlobs({blockId});
    const columns = await getDebugApi(modules).getDebugDataColumnSidecars({blockId});

    expect(blobs.meta.finalized).toBe(c.want);
    expect(columns.meta.finalized).toBe(c.want);
  });

  it.each([
    {name: "finalized checkpoint block", finalized: true, checkpoint: true, want: true},
    {name: "strict finalized ancestor", finalized: true, checkpoint: false, want: true},
    {name: "non-finalized block", finalized: false, checkpoint: false, want: false},
  ])("getBlobSidecars reports pre-gloas block finality finalized=$want for fulu $name", async (c) => {
    const {modules, blockId} = setup("fulu", c.finalized, c.checkpoint);

    const res = await getBeaconBlockApi(defaultApiOptions, modules).getBlobSidecars({blockId});

    expect(res.meta.finalized).toBe(c.want);
  });
});
