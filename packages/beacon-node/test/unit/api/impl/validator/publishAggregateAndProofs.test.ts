import {beforeEach, describe, expect, it, vi} from "vitest";
import {ssz} from "@lodestar/types";
import {getValidatorApi} from "../../../../../src/api/impl/validator/index.js";
import {defaultApiOptions} from "../../../../../src/api/options.js";
import {AggregateAndProofValidationResult} from "../../../../../src/chain/validation/aggregateAndProof.js";
import {SyncState} from "../../../../../src/sync/interface.js";
import {ApiTestModules, getApiTestModules} from "../../../../utils/api.js";

vi.mock("../../../../../src/network/processor/gossipHandlers.js", async (importActual) => {
  const mod = await importActual<typeof import("../../../../../src/network/processor/gossipHandlers.js")>();
  return {...mod, validateGossipFnRetryUnknownRoot: vi.fn()};
});

const {validateGossipFnRetryUnknownRoot} = await import("../../../../../src/network/processor/gossipHandlers.js");

describe("api/validator - publishAggregateAndProofsV2", () => {
  const signedAggregateAndProof = ssz.electra.SignedAggregateAndProof.defaultValue();
  const indexedAttestation = ssz.electra.IndexedAttestation.defaultValue();
  const attDataRootHex = "0x00";

  let modules: ApiTestModules;
  let api: ReturnType<typeof getValidatorApi>;

  beforeEach(() => {
    modules = getApiTestModules();
    api = getValidatorApi(defaultApiOptions, modules);
    vi.spyOn(modules.sync, "state", "get").mockReturnValue(SyncState.Synced);
    modules.chain.aggregatedAttestationPool.add = vi.fn();
    modules.network.publishBeaconAggregateAndProof = vi.fn().mockResolvedValue(1);
    vi.mocked(validateGossipFnRetryUnknownRoot<AggregateAndProofValidationResult>).mockResolvedValue({
      indexedAttestation,
      committeeValidatorIndices: new Uint32Array(1),
      attDataRootHex,
    });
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
});
