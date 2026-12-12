import {beforeEach, describe, expect, it, vi} from "vitest";
import {createChainForkConfig} from "@lodestar/config";
import {config as configDef} from "@lodestar/config/default";
import {ExecutionStatus, PayloadStatus} from "@lodestar/fork-choice";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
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
    expect(res.meta).toMatchObject({executionOptimistic: true, finalized: true});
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

    expect(sidecars.meta).toMatchObject({executionOptimistic: meta.executionOptimistic, finalized: true});
    expect(payload.meta).toMatchObject({executionOptimistic: meta.executionOptimistic, finalized: true});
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
});
