import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createChainForkConfig} from "@lodestar/config";
import {config as defaultConfig} from "@lodestar/config/default";
import {ProtoBlock} from "@lodestar/fork-choice";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {getValidatorApi} from "../../../../../src/api/impl/validator/index.js";
import {defaultApiOptions} from "../../../../../src/api/options.js";
import {BlockInputSource} from "../../../../../src/chain/blocks/blockInput/index.js";
import {AttestationError, AttestationErrorCode, GossipAction} from "../../../../../src/chain/errors/index.js";
import {AggregateAndProofValidationResult} from "../../../../../src/chain/validation/aggregateAndProof.js";
import * as validation from "../../../../../src/chain/validation/index.js";
import {SyncState} from "../../../../../src/sync/interface.js";
import {ApiTestModules, getApiTestModules} from "../../../../utils/api.js";

vi.mock("../../../../../src/network/processor/gossipHandlers.js", async (importActual) => {
  const mod = await importActual<typeof import("../../../../../src/network/processor/gossipHandlers.js")>();
  return {...mod, validateGossipFnRetryUnknownRoot: vi.fn(mod.validateGossipFnRetryUnknownRoot)};
});

const {validateGossipFnRetryUnknownRoot} = await import("../../../../../src/network/processor/gossipHandlers.js");

describe("api/validator - publishAggregateAndProofsV2", () => {
  const signedAggregateAndProof = ssz.electra.SignedAggregateAndProof.defaultValue();
  const indexedAttestation = ssz.electra.IndexedAttestation.defaultValue();
  const attDataRootHex = "0x00";
  const validationResult: AggregateAndProofValidationResult = {
    indexedAttestation,
    committeeValidatorIndices: new Uint32Array(1),
    attDataRootHex,
  };

  let modules: ApiTestModules;
  let api: ReturnType<typeof getValidatorApi>;

  beforeEach(() => {
    modules = getApiTestModules();
    api = getValidatorApi(defaultApiOptions, modules);
    vi.spyOn(modules.sync, "state", "get").mockReturnValue(SyncState.Synced);
    modules.chain.aggregatedAttestationPool.add = vi.fn();
    modules.network.publishBeaconAggregateAndProof = vi.fn().mockResolvedValue(1);
    vi.mocked(validateGossipFnRetryUnknownRoot<AggregateAndProofValidationResult>).mockResolvedValue(validationResult);
  });

  it("applies the aggregate to fork choice", async () => {
    await api.publishAggregateAndProofsV2({signedAggregateAndProofs: [signedAggregateAndProof]});

    expect(modules.chain.forkChoice.onAttestation).toHaveBeenCalledWith(indexedAttestation, attDataRootHex);
    expect(modules.network.publishBeaconAggregateAndProof).toHaveBeenCalledWith(signedAggregateAndProof);
  });

  it("still publishes the aggregate if fork choice rejects it", async () => {
    modules.chain.forkChoice.onAttestation.mockImplementation(() => {
      throw new Error("Unknown head block");
    });

    await expect(
      api.publishAggregateAndProofsV2({signedAggregateAndProofs: [signedAggregateAndProof]})
    ).resolves.not.toThrow();

    expect(modules.network.publishBeaconAggregateAndProof).toHaveBeenCalledWith(signedAggregateAndProof);
  });

  describe("execution payload not seen", () => {
    const signed = ssz.electra.SignedAggregateAndProof.defaultValue();
    const {data} = signed.message.aggregate;
    data.slot = 5;
    data.index = 1;
    data.beaconBlockRoot.fill(0x42);
    const rootHex = toRootHex(data.beaconBlockRoot);
    const payloadNotSeen = new AttestationError(GossipAction.IGNORE, {
      code: AttestationErrorCode.EXECUTION_PAYLOAD_NOT_SEEN,
      beaconBlockRoot: rootHex,
    });

    beforeEach(() => {
      vi.mocked(validateGossipFnRetryUnknownRoot).mockReset();
      vi.spyOn(validation, "validateApiAggregateAndProof")
        .mockRejectedValueOnce(payloadNotSeen)
        .mockResolvedValueOnce(validationResult);
      modules.forkChoice.getBlockHex.mockReturnValue(null);
      modules.network.searchUnknownEnvelope = vi.fn();
      modules.chain.waitForPayload = vi.fn();
      Object.defineProperty(modules.chain.clock, "currentSlot", {value: data.slot, configurable: true});
      Object.defineProperty(modules.chain.clock, "currentSlotWithGossipDisparity", {
        value: data.slot,
        configurable: true,
      });
    });

    afterEach(() => vi.restoreAllMocks());

    it("revalidates and publishes once the payload is imported", async () => {
      modules.chain.waitForPayload.mockResolvedValue(true);

      await api.publishAggregateAndProofsV2({signedAggregateAndProofs: [signed]});

      expect(modules.network.searchUnknownEnvelope).toHaveBeenCalledExactlyOnceWith(
        {slot: data.slot, root: rootHex},
        BlockInputSource.gossip
      );
      expect(modules.chain.waitForPayload).toHaveBeenCalledExactlyOnceWith(data.slot, rootHex);
      expect(validation.validateApiAggregateAndProof).toHaveBeenCalledTimes(2);
      expect(modules.network.publishBeaconAggregateAndProof).toHaveBeenCalledWith(signed);
    });

    it("returns the original error when the wait expires", async () => {
      modules.chain.waitForPayload.mockResolvedValue(false);

      await expect(api.publishAggregateAndProofsV2({signedAggregateAndProofs: [signed]})).rejects.toMatchObject({
        failures: [{index: 0, message: AttestationErrorCode.EXECUTION_PAYLOAD_NOT_SEEN}],
      });

      expect(validation.validateApiAggregateAndProof).toHaveBeenCalledOnce();
      expect(modules.network.publishBeaconAggregateAndProof).not.toHaveBeenCalled();
    });

    it("waits for the payload at most once", async () => {
      vi.mocked(validation.validateApiAggregateAndProof).mockReset().mockRejectedValue(payloadNotSeen);
      modules.chain.waitForPayload.mockResolvedValue(true);

      await expect(api.publishAggregateAndProofsV2({signedAggregateAndProofs: [signed]})).rejects.toMatchObject({
        failures: [{index: 0, message: AttestationErrorCode.EXECUTION_PAYLOAD_NOT_SEEN}],
      });

      expect(modules.network.searchUnknownEnvelope).toHaveBeenCalledOnce();
      expect(modules.chain.waitForPayload).toHaveBeenCalledOnce();
      expect(validation.validateApiAggregateAndProof).toHaveBeenCalledTimes(2);
      expect(modules.network.publishBeaconAggregateAndProof).not.toHaveBeenCalled();
    });

    it("waits for the payload of an aggregate from a past slot", async () => {
      Object.defineProperty(modules.chain.clock, "currentSlot", {value: data.slot + 1});
      Object.defineProperty(modules.chain.clock, "currentSlotWithGossipDisparity", {value: data.slot + 1});
      modules.chain.waitForPayload.mockResolvedValue(true);

      await api.publishAggregateAndProofsV2({signedAggregateAndProofs: [signed]});

      expect(modules.network.searchUnknownEnvelope).toHaveBeenCalledExactlyOnceWith(
        {slot: data.slot, root: rootHex},
        BlockInputSource.gossip
      );
      expect(modules.chain.waitForPayload).toHaveBeenCalledExactlyOnceWith(data.slot, rootHex);
      expect(validation.validateApiAggregateAndProof).toHaveBeenCalledTimes(2);
      expect(modules.network.publishBeaconAggregateAndProof).toHaveBeenCalledWith(signed);
    });

    it("revalidates without waiting when the payload is already imported", async () => {
      modules.forkChoice.getBlockHex.mockReturnValue({} as ProtoBlock);

      await api.publishAggregateAndProofsV2({signedAggregateAndProofs: [signed]});

      expect(modules.network.searchUnknownEnvelope).not.toHaveBeenCalled();
      expect(modules.chain.waitForPayload).not.toHaveBeenCalled();
      expect(validation.validateApiAggregateAndProof).toHaveBeenCalledTimes(2);
      expect(modules.network.publishBeaconAggregateAndProof).toHaveBeenCalledWith(signed);
    });

    it("does not wait for the payload of an aggregate from a far future slot", async () => {
      const config = createChainForkConfig({
        ...defaultConfig,
        ALTAIR_FORK_EPOCH: 0,
        BELLATRIX_FORK_EPOCH: 0,
        CAPELLA_FORK_EPOCH: 0,
        DENEB_FORK_EPOCH: 0,
        ELECTRA_FORK_EPOCH: 0,
        FULU_FORK_EPOCH: 0,
        GLOAS_FORK_EPOCH: 0,
      });
      modules = getApiTestModules({config});
      api = getValidatorApi(defaultApiOptions, modules);
      vi.spyOn(modules.sync, "state", "get").mockReturnValue(SyncState.Synced);
      Object.defineProperty(modules.chain.clock, "currentSlot", {value: 100});
      Object.defineProperty(modules.chain.clock, "currentSlotWithGossipDisparity", {value: 100});
      modules.forkChoice.getBlockDefaultStatus.mockReturnValue({slot: 99} as ProtoBlock);
      modules.forkChoice.getBlockHex.mockReturnValue(null);
      modules.network.searchUnknownEnvelope = vi.fn();
      modules.chain.waitForPayload = vi.fn();
      vi.mocked(validation.validateApiAggregateAndProof).mockRestore();
      const farFutureSigned = ssz.electra.SignedAggregateAndProof.clone(signed);
      farFutureSigned.message.aggregate.data.slot = 1_000_000;

      await expect(
        api.publishAggregateAndProofsV2({signedAggregateAndProofs: [farFutureSigned]})
      ).rejects.toMatchObject({
        failures: [{index: 0, message: AttestationErrorCode.EXECUTION_PAYLOAD_NOT_SEEN}],
      });

      expect(modules.forkChoice.getBlockDefaultStatus).toHaveBeenCalled();
      expect(modules.network.searchUnknownEnvelope).not.toHaveBeenCalled();
      expect(modules.chain.waitForPayload).not.toHaveBeenCalled();
    });
  });
});
