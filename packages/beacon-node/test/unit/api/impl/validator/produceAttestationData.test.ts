import {beforeEach, describe, expect, it, vi} from "vitest";
import {createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {ExecutionStatus, PayloadStatus, ProtoBlock} from "@lodestar/fork-choice";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {toRootHex} from "@lodestar/utils";
import {getValidatorApi} from "../../../../../src/api/impl/validator/index.js";
import {defaultApiOptions} from "../../../../../src/api/options.js";
import {
  PayloadEnvelopeInput,
  PayloadEnvelopeInputSource,
} from "../../../../../src/chain/blocks/payloadEnvelopeInput/index.js";
import {ZERO_HASH_HEX} from "../../../../../src/constants/index.js";
import {SyncState} from "../../../../../src/sync/interface.js";
import {ApiTestModules, getApiTestModules} from "../../../../utils/api.js";

describe("api - validator - produceAttestationData", () => {
  let modules: ApiTestModules;
  let api: ReturnType<typeof getValidatorApi>;

  beforeEach(() => {
    modules = getApiTestModules();
    api = getValidatorApi(defaultApiOptions, modules);
  });

  it("Should throw when node is not synced", async () => {
    // Set the node's state to way back from current slot
    const currentSlot = 100000;
    const headSlot = 0;
    vi.spyOn(modules.chain.clock, "currentSlot", "get").mockReturnValue(currentSlot);
    vi.spyOn(modules.sync, "state", "get").mockReturnValue(SyncState.SyncingFinalized);
    modules.forkChoice.getHead.mockReturnValue({slot: headSlot} as ProtoBlock);

    await expect(api.produceAttestationData({committeeIndex: 0, slot: 0})).rejects.toThrow("Node is syncing");
  });

  it("Should throw error when node is initializing", async () => {
    const currentSlot = 100000;
    vi.spyOn(modules.chain.clock, "currentSlot", "get").mockReturnValue(currentSlot);
    vi.spyOn(modules.sync, "state", "get").mockReturnValue(SyncState.Initializing);

    // Should not allow any call to validator API
    await expect(api.produceAttestationData({committeeIndex: 0, slot: 0})).rejects.toThrow(
      "Node is syncing - waiting for peers after a restart"
    );
  });

  describe("optimistic head", () => {
    // Head in epoch 1, past the target at its start slot, so head and target differ
    const headSlot = SLOTS_PER_EPOCH + 1;
    const headRoot = Buffer.alloc(32, 1);
    const targetRoot = Buffer.alloc(32, 2);
    const gloasConfig = createChainForkConfig({
      ...defaultChainConfig,
      ALTAIR_FORK_EPOCH: 0,
      BELLATRIX_FORK_EPOCH: 0,
      CAPELLA_FORK_EPOCH: 0,
      DENEB_FORK_EPOCH: 0,
      ELECTRA_FORK_EPOCH: 0,
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: 0,
    });

    function setup(config = modules.config, headStatus = ExecutionStatus.Syncing, currentSlot = headSlot + 1): void {
      modules = getApiTestModules({config});
      modules.config = config;
      api = getValidatorApi(defaultApiOptions, modules);

      vi.spyOn(modules.chain.clock, "currentSlot", "get").mockReturnValue(currentSlot);
      vi.spyOn(modules.sync, "state", "get").mockReturnValue(SyncState.Synced);
      modules.chain.getHeadState.mockReturnValue({
        slot: headSlot,
        getBlockRootAtSlot: () => targetRoot,
      } as unknown as IBeaconStateView);
      modules.forkChoice.getHead.mockReturnValue({blockRoot: toRootHex(headRoot)} as ProtoBlock);
      // Only the head is optimistic, the target is validated
      modules.forkChoice.getBlockDefaultStatus.mockImplementation(
        (root) =>
          ({
            executionStatus: toRootHex(root) === toRootHex(targetRoot) ? ExecutionStatus.Valid : headStatus,
            dataAvailabilityStatus: DataAvailabilityStatus.Available,
          }) as ProtoBlock
      );
      Object.defineProperty(modules.chain, "getHeadStateAtEpoch", {
        value: vi.fn().mockResolvedValue({currentJustifiedCheckpoint: {epoch: 0, root: Buffer.alloc(32)}}),
      });
    }

    it("Should throw when the head is optimistic but the target is not", async () => {
      setup();

      await expect(api.produceAttestationData({committeeIndex: 0, slot: headSlot + 1})).rejects.toThrow(
        "Node is syncing"
      );
    });

    it("Should throw post-gloas when the FULL head is optimistic", async () => {
      // The head's PENDING variant is valid, its payload (FULL variant) is not
      setup(gloasConfig, ExecutionStatus.Valid);
      modules.forkChoice.getCanonicalBlockByRoot.mockReturnValue({
        slot: headSlot,
        blockRoot: toRootHex(headRoot),
        payloadStatus: PayloadStatus.FULL,
        executionStatus: ExecutionStatus.Syncing,
      } as ProtoBlock);

      await expect(api.produceAttestationData({committeeIndex: 0, slot: headSlot + 1})).rejects.toThrow(
        "Node is syncing"
      );
    });

    it("Should vote for the FULL head post-gloas when its payload is validated", async () => {
      setup(gloasConfig, ExecutionStatus.Valid);
      modules.forkChoice.getCanonicalBlockByRoot.mockReturnValue({
        slot: headSlot,
        blockRoot: toRootHex(headRoot),
        payloadStatus: PayloadStatus.FULL,
        executionStatus: ExecutionStatus.Valid,
      } as ProtoBlock);

      const {data} = await api.produceAttestationData({committeeIndex: 0, slot: headSlot + 1});
      if (data instanceof Uint8Array) {
        throw Error("Expected attestation data object");
      }
      expect(data.index).toBe(1);
      expect(toRootHex(data.beaconBlockRoot)).toBe(toRootHex(headRoot));
    });

    it("Should vote index 1 for a Fulu head at a Gloas slot", async () => {
      const slot = 2 * SLOTS_PER_EPOCH;
      setup(createChainForkConfig({...gloasConfig, GLOAS_FORK_EPOCH: 2}), ExecutionStatus.Valid, slot);
      modules.forkChoice.getCanonicalBlockByRoot.mockReturnValue({
        slot: headSlot,
        blockRoot: toRootHex(headRoot),
        parentBlockHash: null,
        payloadStatus: PayloadStatus.FULL,
        executionStatus: ExecutionStatus.Valid,
      } as ProtoBlock);

      const {data} = await api.produceAttestationData({committeeIndex: 0, slot});
      if (data instanceof Uint8Array) {
        throw Error("Expected attestation data object");
      }
      expect(data.index).toBe(1);
      expect(toRootHex(data.beaconBlockRoot)).toBe(toRootHex(headRoot));
    });

    it("Should vote same-slot post-gloas when only the FULL head is optimistic", async () => {
      // Same-slot votes support the PENDING variant, which is valid
      setup(gloasConfig, ExecutionStatus.Valid);
      modules.forkChoice.getCanonicalBlockByRoot.mockReturnValue({
        slot: headSlot,
        blockRoot: toRootHex(headRoot),
        payloadStatus: PayloadStatus.FULL,
        executionStatus: ExecutionStatus.Syncing,
      } as ProtoBlock);

      const {data} = await api.produceAttestationData({committeeIndex: 0, slot: headSlot});
      if (data instanceof Uint8Array) {
        throw Error("Expected attestation data object");
      }
      expect(data.index).toBe(0);
    });

    it("Should throw same-slot post-gloas when the PENDING head is optimistic", async () => {
      setup(gloasConfig, ExecutionStatus.Syncing);
      modules.forkChoice.getCanonicalBlockByRoot.mockReturnValue({
        slot: headSlot,
        blockRoot: toRootHex(headRoot),
        payloadStatus: PayloadStatus.FULL,
        executionStatus: ExecutionStatus.Syncing,
      } as ProtoBlock);

      await expect(api.produceAttestationData({committeeIndex: 0, slot: headSlot})).rejects.toThrow("Node is syncing");
    });
  });

  describe("producePayloadAttestationData", () => {
    it("Should throw before Gloas", async () => {
      await expect(api.producePayloadAttestationData({slot: 0})).rejects.toThrow(
        "producePayloadAttestationData is not supported before Gloas"
      );
    });

    it("Should produce payload attestation data for the canonical block", async () => {
      const gloasConfig = createChainForkConfig({
        ...defaultChainConfig,
        ALTAIR_FORK_EPOCH: 0,
        BELLATRIX_FORK_EPOCH: 0,
        CAPELLA_FORK_EPOCH: 0,
        DENEB_FORK_EPOCH: 0,
        ELECTRA_FORK_EPOCH: 0,
        FULU_FORK_EPOCH: 0,
        GLOAS_FORK_EPOCH: 0,
      });
      modules = getApiTestModules({config: gloasConfig});
      modules.config = gloasConfig;
      api = getValidatorApi(defaultApiOptions, modules);

      modules.forkChoice.getCanonicalBlockAtSlot.mockReturnValue({
        slot: 0,
        blockRoot: ZERO_HASH_HEX,
      } as ProtoBlock);
      vi.mocked(modules.chain.clock.secFromSlot).mockReturnValue(0);
      vi.mocked(modules.chain.seenPayloadEnvelopeInputCache.get).mockReturnValue({
        hasPayloadEnvelope: () => true,
        getPayloadEnvelopeSource: () => ({source: PayloadEnvelopeInputSource.gossip, seenTimestampSec: 0}),
        hasAllData: () => true,
      } as PayloadEnvelopeInput);

      const res = await api.producePayloadAttestationData({slot: 0});
      if (res.data === undefined || res.data instanceof Uint8Array) {
        throw Error("Expected payload attestation data object");
      }

      expect(toRootHex(res.data.beaconBlockRoot)).toBe(ZERO_HASH_HEX);
      expect(res.data.slot).toBe(0);
      expect(res.data.payloadPresent).toBe(true);
      expect(res.data.blobDataAvailable).toBe(true);
    });

    it("Should return no data when no canonical block has been seen for the assigned slot", async () => {
      const gloasConfig = createChainForkConfig({
        ...defaultChainConfig,
        ALTAIR_FORK_EPOCH: 0,
        BELLATRIX_FORK_EPOCH: 0,
        CAPELLA_FORK_EPOCH: 0,
        DENEB_FORK_EPOCH: 0,
        ELECTRA_FORK_EPOCH: 0,
        FULU_FORK_EPOCH: 0,
        GLOAS_FORK_EPOCH: 0,
      });
      modules = getApiTestModules({config: gloasConfig});
      modules.config = gloasConfig;
      api = getValidatorApi(defaultApiOptions, modules);

      modules.forkChoice.getCanonicalBlockAtSlot.mockReturnValue(null);

      const res = await api.producePayloadAttestationData({slot: 1});
      expect(res.data).toBeUndefined();
    });
  });
});
