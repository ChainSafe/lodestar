import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {getValidatorApi} from "../../../../../src/api/impl/validator/index.js";
import {defaultApiOptions} from "../../../../../src/api/options.js";
import {SyncCommitteeErrorCode} from "../../../../../src/chain/errors/index.js";
import * as validation from "../../../../../src/chain/validation/syncCommitteeContributionAndProof.js";
import {ApiTestModules, getApiTestModules} from "../../../../utils/api.js";

describe("api/validator - publishContributionAndProofs", () => {
  const signed = ssz.altair.SignedContributionAndProof.defaultValue();
  const {contribution} = signed.message;
  contribution.slot = 3;
  contribution.beaconBlockRoot.fill(0x42);
  const args = {contributionAndProofs: [signed]};
  const unknownRootError = {
    statusCode: 400,
    failures: [{index: 0, message: SyncCommitteeErrorCode.UNKNOWN_BEACON_BLOCK_ROOT}],
  };
  let modules: ApiTestModules;
  let api: ReturnType<typeof getValidatorApi>;

  beforeEach(() => {
    modules = getApiTestModules();
    api = getValidatorApi(defaultApiOptions, modules);
    vi.spyOn(modules.chain.clock, "isCurrentSlotGivenGossipDisparity").mockReturnValue(true);
    modules.forkChoice.hasBlock.mockReturnValue(false);
    modules.network.searchUnknownBlock = vi.fn();
    modules.chain.waitForBlock = vi.fn();
    modules.chain.syncContributionAndProofPool.add = vi.fn();
    modules.network.publishContributionAndProof = vi.fn();
  });

  afterEach(() => vi.restoreAllMocks());

  it("revalidates and publishes when the signed block arrives", async () => {
    const validateContribution = validation.validateSyncCommitteeGossipContributionAndProof;
    vi.spyOn(validation, "validateSyncCommitteeGossipContributionAndProof")
      .mockImplementationOnce(validateContribution)
      .mockResolvedValueOnce({syncCommitteeParticipantIndices: [0]});
    modules.chain.waitForBlock.mockResolvedValue(true);

    await api.publishContributionAndProofs(args);

    expect(modules.chain.waitForBlock).toHaveBeenCalledExactlyOnceWith(
      contribution.slot,
      toRootHex(contribution.beaconBlockRoot)
    );
    expect(modules.network.searchUnknownBlock).toHaveBeenCalledOnce();
    expect(modules.chain.syncContributionAndProofPool.add).toHaveBeenCalledExactlyOnceWith(signed.message, 1, true);
    expect(modules.network.publishContributionAndProof).toHaveBeenCalledExactlyOnceWith(signed);
  });

  it("returns the original error when the wait expires", async () => {
    modules.chain.waitForBlock.mockResolvedValue(false);

    await expect(api.publishContributionAndProofs(args)).rejects.toMatchObject(unknownRootError);

    expect(modules.chain.waitForBlock).toHaveBeenCalledOnce();
    expect(modules.network.publishContributionAndProof).not.toHaveBeenCalled();
  });

  it("skips the lookup when the contribution slot is outside gossip clock disparity", async () => {
    vi.mocked(modules.chain.clock.isCurrentSlotGivenGossipDisparity).mockReturnValue(false);

    await expect(api.publishContributionAndProofs(args)).rejects.toMatchObject(unknownRootError);

    expect(modules.network.searchUnknownBlock).not.toHaveBeenCalled();
    expect(modules.chain.waitForBlock).not.toHaveBeenCalled();
  });
});
