import {Mocked, beforeEach, describe, expect, it, vi} from "vitest";
import {BitArray} from "@chainsafe/ssz";
import {createBeaconConfig} from "@lodestar/config";
import {config as configDef} from "@lodestar/config/default";
import {SecretKey} from "@lodestar/native/blst";
import {ForkName, MAX_COMMITTEES_PER_SLOT} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {getBeaconPoolApi} from "../../../../../../src/api/impl/beacon/pool/index.js";
import {AttestationError, AttestationErrorCode, GossipAction} from "../../../../../../src/chain/errors/index.js";
import {AttestationPool} from "../../../../../../src/chain/opPools/attestationPool.js";
import {InsertOutcome, OpPoolError, OpPoolErrorCode} from "../../../../../../src/chain/opPools/types.js";
import {
  ClEvent,
  TelemetryRecord,
  TelemetrySession,
  VoteTelemetry,
} from "../../../../../../src/chain/pq/telemetry/index.js";
import {AttestationValidationResult} from "../../../../../../src/chain/validation/attestation.js";
import {ApiTestModules, getApiTestModules} from "../../../../../utils/api.js";

vi.mock("../../../../../../src/network/processor/gossipHandlers.js", async (importActual) => {
  const mod = await importActual<typeof import("../../../../../../src/network/processor/gossipHandlers.js")>();
  return {...mod, validateGossipFnRetryUnknownRoot: vi.fn()};
});

const {validateGossipFnRetryUnknownRoot} = await import("../../../../../../src/network/processor/gossipHandlers.js");

describe("api - beacon - submitPoolAttestationsV2", () => {
  const config = createBeaconConfig(
    {
      ...configDef,
      ALTAIR_FORK_EPOCH: 0,
      BELLATRIX_FORK_EPOCH: 0,
      CAPELLA_FORK_EPOCH: 0,
      DENEB_FORK_EPOCH: 0,
      ELECTRA_FORK_EPOCH: 0,
    },
    Buffer.alloc(32)
  );
  const subnet = 7;

  let modules: ApiTestModules;
  let api: ReturnType<typeof getBeaconPoolApi>;
  let attestationPool: Pick<Mocked<AttestationPool>, "add" | "getAll">;

  beforeEach(() => {
    modules = getApiTestModules({config});
    attestationPool = {add: vi.fn().mockReturnValue(InsertOutcome.NewData), getAll: vi.fn()};
    Object.defineProperty(modules.chain, "attestationPool", {value: attestationPool});
    modules.network.publishBeaconAttestation = vi.fn().mockResolvedValue(1);
    // No aggregator duty registered for this (subnet, slot), ie. the validator client did not send
    // `is_aggregator: true` in `prepareBeaconCommitteeSubnet`
    modules.network.shouldAggregate = vi.fn().mockReturnValue(false);

    const validationResult: AttestationValidationResult = {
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

    expect(modules.network.publishBeaconAttestation).toHaveBeenCalledWith(attestation, subnet, undefined);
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

    expect(modules.network.publishBeaconAttestation).toHaveBeenCalledWith(attestation, subnet, undefined);
  });

  it("publishes the attestation on the subnet", async () => {
    const attestation = ssz.electra.SingleAttestation.defaultValue();

    await api.submitPoolAttestationsV2({signedAttestations: [attestation]});

    expect(modules.network.publishBeaconAttestation).toHaveBeenCalledWith(attestation, subnet, undefined);
  });

  it("publishes when the telemetry loss counter throws at summary capacity", async () => {
    const attestation = ssz.electra.SingleAttestation.defaultValue();
    const observationLosses = {inc: vi.fn()};
    const session = new TelemetrySession(
      {nodeId: "bn", serviceName: "lodestar-bn"},
      () => ({export: vi.fn(), close: async () => {}}),
      {
        generated: {inc: vi.fn()},
        dropped: {inc: vi.fn()},
        exportErrors: {inc: vi.fn()},
        rejectedSubmissions: {inc: vi.fn()},
        hookFailures: {inc: vi.fn()},
        observationLosses,
      },
      modules.logger
    );
    try {
      const votes = new VoteTelemetry(
        config,
        "single_attestation",
        {slotsPerEpoch: 8, slotPositions: [0]},
        {
          deploymentRef: "run-1/nodes.json",
          clientCommit: "test",
          genesisTime: 0,
          slotDurationMs: 12000,
          getCurrentSlot: () => 0,
        },
        session
      );
      Object.defineProperty(modules.chain, "attestationTelemetry", {value: votes});
      vi.spyOn(session, "takeSummarySlot").mockReturnValue(false);
      observationLosses.inc.mockImplementation(() => {
        throw Error("counter failed");
      });

      await api.submitPoolAttestationsV2({signedAttestations: [attestation]});

      expect(observationLosses.inc).toHaveBeenCalledWith({event: ClEvent.objectPublication, reason: "capacity"}, 1);
      expect(modules.network.publishBeaconAttestation).toHaveBeenCalledWith(attestation, subnet, undefined);
    } finally {
      await session.close();
    }
  });

  it("records a copy of a vote it published, found already known, as a publication suppressed before the call", async () => {
    const records: TelemetryRecord[] = [];
    const session = new TelemetrySession(
      {nodeId: "bn", serviceName: "lodestar-bn"},
      () => ({export: (record) => void records.push(record), close: async () => {}}),
      null,
      modules.logger
    );
    try {
      const votes = new VoteTelemetry(
        config,
        "single_attestation",
        {slotsPerEpoch: 8, slotPositions: [0]},
        {deploymentRef: "run-1", clientCommit: "test", genesisTime: 0, slotDurationMs: 12000, getCurrentSlot: () => 0},
        session
      );
      Object.defineProperty(modules.chain, "attestationTelemetry", {value: votes});
      const attestation = ssz.electra.SingleAttestation.defaultValue();
      // A different vote of the same validator for the same target epoch, which the gossip checks find known too.
      // Copied before hashing, which caches the root of the attestation data on it.
      const competing = {...attestation, data: {...attestation.data, beaconBlockRoot: Buffer.alloc(32, 1)}};
      await api.submitPoolAttestationsV2({signedAttestations: [attestation]});
      expect(modules.network.publishBeaconAttestation).toHaveBeenCalledOnce();

      vi.mocked(validateGossipFnRetryUnknownRoot<AttestationValidationResult>).mockRejectedValue(
        new AttestationError(GossipAction.IGNORE, {
          code: AttestationErrorCode.ATTESTATION_ALREADY_KNOWN,
          targetEpoch: 0,
          validatorIndex: 0,
        })
      );
      await api.submitPoolAttestationsV2({signedAttestations: [{...attestation}, competing]});

      expect(modules.network.publishBeaconAttestation).toHaveBeenCalledOnce();
      const suppressed = records.filter(
        (record) =>
          record.event_name === ClEvent.objectPublication &&
          (record.data.result as {outcome: string}).outcome === "duplicate_suppressed"
      );
      expect(suppressed).toHaveLength(1);
      expect(suppressed[0].data).toMatchObject({
        object: {
          fork_digest: {missing: "not_exposed"},
          signed_vote_root: toRootHex(ssz.electra.SingleAttestation.hashTreeRoot(attestation)),
        },
        invoked: {missing: "not_reached"},
        result: {outcome: "duplicate_suppressed", stage: "local", reason: "duplicate"},
      });
    } finally {
      await session.close();
    }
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
});
