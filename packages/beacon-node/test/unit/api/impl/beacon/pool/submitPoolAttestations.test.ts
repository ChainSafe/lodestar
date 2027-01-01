import {Mocked, afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {BitArray} from "@chainsafe/ssz";
import {createChainForkConfig} from "@lodestar/config";
import {config as configDef} from "@lodestar/config/default";
import {ProtoBlock} from "@lodestar/fork-choice";
import {SecretKey} from "@lodestar/native/blst";
import {ForkName, MAX_COMMITTEES_PER_SLOT} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {getBeaconPoolApi} from "../../../../../../src/api/impl/beacon/pool/index.js";
import {BlockInputSource} from "../../../../../../src/chain/blocks/blockInput/index.js";
import {AttestationError, AttestationErrorCode, GossipAction} from "../../../../../../src/chain/errors/index.js";
import {AttestationPool} from "../../../../../../src/chain/opPools/attestationPool.js";
import {InsertOutcome, OpPoolError, OpPoolErrorCode} from "../../../../../../src/chain/opPools/types.js";
import {AttestationValidationResult} from "../../../../../../src/chain/validation/attestation.js";
import * as validation from "../../../../../../src/chain/validation/index.js";
import {ApiTestModules, getApiTestModules} from "../../../../../utils/api.js";

vi.mock("../../../../../../src/network/processor/gossipHandlers.js", async (importActual) => {
  const mod = await importActual<typeof import("../../../../../../src/network/processor/gossipHandlers.js")>();
  return {...mod, validateGossipFnRetryUnknownRoot: vi.fn(mod.validateGossipFnRetryUnknownRoot)};
});

const {validateGossipFnRetryUnknownRoot} = await import("../../../../../../src/network/processor/gossipHandlers.js");

describe("api - beacon - submitPoolAttestationsV2", () => {
  const config = createChainForkConfig({
    ...configDef,
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 0,
    ELECTRA_FORK_EPOCH: 0,
  });
  const subnet = 7;

  let modules: ApiTestModules;
  let api: ReturnType<typeof getBeaconPoolApi>;
  let attestationPool: Pick<Mocked<AttestationPool>, "add" | "getAll">;
  let validationResult: AttestationValidationResult;

  beforeEach(() => {
    modules = getApiTestModules({config});
    attestationPool = {add: vi.fn().mockReturnValue(InsertOutcome.NewData), getAll: vi.fn()};
    Object.defineProperty(modules.chain, "attestationPool", {value: attestationPool});
    modules.network.publishBeaconAttestation = vi.fn().mockResolvedValue(1);
    // No aggregator duty registered for this (subnet, slot), ie. the validator client did not send
    // `is_aggregator: true` in `prepareBeaconCommitteeSubnet`
    modules.network.shouldAggregate = vi.fn().mockReturnValue(false);

    validationResult = {
      attestation: ssz.electra.SingleAttestation.defaultValue(),
      indexedAttestation: ssz.electra.IndexedAttestation.defaultValue(),
      subnet,
      attDataRootHex: "0x00",
      committeeIndex: 0,
      validatorCommitteeIndex: 0,
      committeeSize: 64,
    };
    vi.mocked(validateGossipFnRetryUnknownRoot<AttestationValidationResult>).mockResolvedValue(validationResult);

    api = getBeaconPoolApi(modules);
  });

  it("adds the attestation to the pool even if we have no aggregator duty", async () => {
    const attestation = ssz.electra.SingleAttestation.defaultValue();

    await api.submitPoolAttestationsV2({signedAttestations: [attestation]});

    expect(attestationPool.add).toHaveBeenCalledOnce();
    // api attestations are always inserted with priority so they are not rejected for being late
    expect(attestationPool.add).toHaveBeenCalledWith(0, attestation, "0x00", 0, 64, true);
  });

  it("still publishes the attestation if it can not be added to the pool", async () => {
    const attestation = ssz.electra.SingleAttestation.defaultValue();
    attestationPool.add.mockImplementation(() => {
      throw new OpPoolError({code: OpPoolErrorCode.REACHED_MAX_PER_SLOT});
    });

    await expect(api.submitPoolAttestationsV2({signedAttestations: [attestation]})).resolves.not.toThrow();

    expect(modules.network.publishBeaconAttestation).toHaveBeenCalledWith(attestation, subnet);
  });

  it("applies the attestation to fork choice", async () => {
    const attestation = ssz.electra.SingleAttestation.defaultValue();

    await api.submitPoolAttestationsV2({signedAttestations: [attestation]});

    expect(modules.chain.forkChoice.onAttestation).toHaveBeenCalledWith(
      ssz.electra.IndexedAttestation.defaultValue(),
      "0x00"
    );
  });

  it("still publishes the attestation if fork choice rejects it", async () => {
    const attestation = ssz.electra.SingleAttestation.defaultValue();
    modules.chain.forkChoice.onAttestation.mockImplementation(() => {
      throw new Error("Unknown head block");
    });

    await expect(api.submitPoolAttestationsV2({signedAttestations: [attestation]})).resolves.not.toThrow();

    expect(modules.network.publishBeaconAttestation).toHaveBeenCalledWith(attestation, subnet);
  });

  it("publishes the attestation on the subnet", async () => {
    const attestation = ssz.electra.SingleAttestation.defaultValue();

    await api.submitPoolAttestationsV2({signedAttestations: [attestation]});

    expect(modules.network.publishBeaconAttestation).toHaveBeenCalledWith(attestation, subnet);
  });

  it("exposes a submitted single attestation through the filtered pool endpoint", async () => {
    const pool = new AttestationPool(config, modules.chain.clock);
    attestationPool.add.mockImplementation(pool.add.bind(pool));
    attestationPool.getAll.mockImplementation(pool.getAll.bind(pool));
    modules.chain.aggregatedAttestationPool.getAll = vi.fn().mockReturnValue([]);

    const committeeIndex = 3;
    const validatorCommitteeIndex = 2;
    const committeeSize = 64;
    const attestation = {...ssz.electra.SingleAttestation.defaultValue(), committeeIndex};
    const dataRoot = ssz.phase0.AttestationData.hashTreeRoot(attestation.data);
    attestation.signature = SecretKey.fromBytes(Buffer.alloc(32, 1)).sign(dataRoot).toBytes();
    vi.mocked(validateGossipFnRetryUnknownRoot<AttestationValidationResult>).mockResolvedValue({
      attestation,
      indexedAttestation: ssz.electra.IndexedAttestation.defaultValue(),
      subnet,
      attDataRootHex: toRootHex(dataRoot),
      committeeIndex,
      validatorCommitteeIndex,
      committeeSize,
    });

    await api.submitPoolAttestationsV2({signedAttestations: [attestation]});

    expect(await api.getPoolAttestationsV2({slot: attestation.data.slot, committeeIndex})).toEqual({
      data: [
        {
          data: attestation.data,
          signature: attestation.signature,
          aggregationBits: BitArray.fromSingleBit(committeeSize, validatorCommitteeIndex),
          committeeBits: BitArray.fromSingleBit(MAX_COMMITTEES_PER_SLOT, committeeIndex),
        },
      ],
      meta: {version: ForkName.electra},
    });
  });

  describe("execution payload not seen", () => {
    const attestation = ssz.electra.SingleAttestation.defaultValue();
    attestation.data.slot = 5;
    attestation.data.index = 1;
    attestation.data.beaconBlockRoot.fill(0x42);
    const rootHex = toRootHex(attestation.data.beaconBlockRoot);
    const payloadNotSeen = new AttestationError(GossipAction.IGNORE, {
      code: AttestationErrorCode.EXECUTION_PAYLOAD_NOT_SEEN,
      beaconBlockRoot: rootHex,
    });

    beforeEach(() => {
      vi.mocked(validateGossipFnRetryUnknownRoot).mockReset();
      vi.spyOn(validation, "validateApiAttestation")
        .mockRejectedValueOnce(payloadNotSeen)
        .mockResolvedValueOnce(validationResult);
      modules.forkChoice.getBlockHex.mockReturnValue(null);
      modules.network.searchUnknownEnvelope = vi.fn();
      modules.chain.waitForPayload = vi.fn();
      setClock(attestation.data.slot, attestation.data.slot);
    });

    function setClock(currentSlot: number, currentSlotWithGossipDisparity: number): void {
      Object.defineProperty(modules.chain.clock, "currentSlot", {value: currentSlot, configurable: true});
      Object.defineProperty(modules.chain.clock, "currentSlotWithGossipDisparity", {
        value: currentSlotWithGossipDisparity,
        configurable: true,
      });
    }

    afterEach(() => vi.restoreAllMocks());

    it("revalidates and publishes once the payload is imported", async () => {
      modules.chain.waitForPayload.mockResolvedValue(true);

      await api.submitPoolAttestationsV2({signedAttestations: [attestation]});

      expect(modules.network.searchUnknownEnvelope).toHaveBeenCalledExactlyOnceWith(
        {slot: attestation.data.slot, root: rootHex},
        BlockInputSource.gossip
      );
      expect(modules.chain.waitForPayload).toHaveBeenCalledExactlyOnceWith(attestation.data.slot, rootHex);
      expect(validation.validateApiAttestation).toHaveBeenCalledTimes(2);
      expect(modules.network.publishBeaconAttestation).toHaveBeenCalledWith(attestation, subnet);
    });

    it("returns the original error when the wait expires", async () => {
      modules.chain.waitForPayload.mockResolvedValue(false);

      await expect(api.submitPoolAttestationsV2({signedAttestations: [attestation]})).rejects.toMatchObject({
        failures: [{index: 0, message: AttestationErrorCode.EXECUTION_PAYLOAD_NOT_SEEN}],
      });

      expect(validation.validateApiAttestation).toHaveBeenCalledOnce();
      expect(modules.network.publishBeaconAttestation).not.toHaveBeenCalled();
    });

    it("waits for the payload at most once", async () => {
      vi.mocked(validation.validateApiAttestation).mockReset().mockRejectedValue(payloadNotSeen);
      modules.chain.waitForPayload.mockResolvedValue(true);

      await expect(api.submitPoolAttestationsV2({signedAttestations: [attestation]})).rejects.toMatchObject({
        failures: [{index: 0, message: AttestationErrorCode.EXECUTION_PAYLOAD_NOT_SEEN}],
      });

      expect(modules.network.searchUnknownEnvelope).toHaveBeenCalledOnce();
      expect(modules.chain.waitForPayload).toHaveBeenCalledOnce();
      expect(validation.validateApiAttestation).toHaveBeenCalledTimes(2);
      expect(modules.network.publishBeaconAttestation).not.toHaveBeenCalled();
    });

    it("waits for the payload of an attestation from a past slot", async () => {
      setClock(attestation.data.slot + 1, attestation.data.slot + 1);
      modules.chain.waitForPayload.mockResolvedValue(true);

      await api.submitPoolAttestationsV2({signedAttestations: [attestation]});

      expect(modules.network.searchUnknownEnvelope).toHaveBeenCalledExactlyOnceWith(
        {slot: attestation.data.slot, root: rootHex},
        BlockInputSource.gossip
      );
      expect(modules.chain.waitForPayload).toHaveBeenCalledExactlyOnceWith(attestation.data.slot, rootHex);
      expect(validation.validateApiAttestation).toHaveBeenCalledTimes(2);
      expect(modules.network.publishBeaconAttestation).toHaveBeenCalledWith(attestation, subnet);
    });

    it("waits for the payload of an attestation from the next slot within clock disparity", async () => {
      setClock(attestation.data.slot - 1, attestation.data.slot);
      modules.chain.waitForPayload.mockResolvedValue(true);

      await api.submitPoolAttestationsV2({signedAttestations: [attestation]});

      expect(modules.chain.waitForPayload).toHaveBeenCalledExactlyOnceWith(attestation.data.slot, rootHex);
      expect(validation.validateApiAttestation).toHaveBeenCalledTimes(2);
      expect(modules.network.publishBeaconAttestation).toHaveBeenCalledWith(attestation, subnet);
    });

    it("waits for the payload after waiting for the block", async () => {
      const unknownBlock = new AttestationError(GossipAction.IGNORE, {
        code: AttestationErrorCode.UNKNOWN_OR_PREFINALIZED_BEACON_BLOCK_ROOT,
        root: rootHex,
      });
      vi.mocked(validation.validateApiAttestation)
        .mockReset()
        .mockRejectedValueOnce(unknownBlock)
        .mockRejectedValueOnce(payloadNotSeen)
        .mockResolvedValueOnce(validationResult);
      modules.network.searchUnknownBlock = vi.fn();
      modules.chain.waitForBlock = vi.fn().mockResolvedValue(true);
      modules.chain.waitForPayload.mockResolvedValue(true);

      await api.submitPoolAttestationsV2({signedAttestations: [attestation]});

      expect(modules.chain.waitForBlock).toHaveBeenCalledOnce();
      expect(modules.chain.waitForPayload).toHaveBeenCalledOnce();
      expect(validation.validateApiAttestation).toHaveBeenCalledTimes(3);
      expect(modules.network.publishBeaconAttestation).toHaveBeenCalledWith(attestation, subnet);
    });

    it("revalidates without waiting when the payload is already imported", async () => {
      modules.forkChoice.getBlockHex.mockReturnValue({} as ProtoBlock);

      await api.submitPoolAttestationsV2({signedAttestations: [attestation]});

      expect(modules.network.searchUnknownEnvelope).not.toHaveBeenCalled();
      expect(modules.chain.waitForPayload).not.toHaveBeenCalled();
      expect(validation.validateApiAttestation).toHaveBeenCalledTimes(2);
      expect(modules.network.publishBeaconAttestation).toHaveBeenCalledWith(attestation, subnet);
    });

    it("does not wait for the payload of an attestation from a far future slot", async () => {
      const gloasConfig = createChainForkConfig({...config, FULU_FORK_EPOCH: 0, GLOAS_FORK_EPOCH: 0});
      modules = getApiTestModules({config: gloasConfig});
      api = getBeaconPoolApi(modules);
      Object.defineProperty(modules.chain.clock, "currentSlot", {value: 100});
      Object.defineProperty(modules.chain.clock, "currentSlotWithGossipDisparity", {value: 100});
      modules.forkChoice.getBlockDefaultStatus.mockReturnValue({slot: 99} as ProtoBlock);
      modules.forkChoice.getBlockHex.mockReturnValue(null);
      modules.forkChoice.hasBlockHexUnsafe.mockReturnValue(true);
      modules.network.searchUnknownEnvelope = vi.fn();
      modules.chain.waitForPayload = vi.fn();
      vi.mocked(validation.validateApiAttestation).mockRestore();
      const farFutureAttestation = ssz.electra.SingleAttestation.clone(attestation);
      farFutureAttestation.data.slot = 1_000_000;

      await expect(api.submitPoolAttestationsV2({signedAttestations: [farFutureAttestation]})).rejects.toMatchObject({
        failures: [{index: 0, message: AttestationErrorCode.EXECUTION_PAYLOAD_NOT_SEEN}],
      });

      expect(modules.forkChoice.hasBlockHexUnsafe).toHaveBeenCalledWith(rootHex);
      expect(modules.network.searchUnknownEnvelope).not.toHaveBeenCalled();
      expect(modules.chain.waitForPayload).not.toHaveBeenCalled();
    });
  });
});
