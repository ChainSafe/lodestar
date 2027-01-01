import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {computeDescriptor} from "@chainsafe/persistent-merkle-tree";
import {BitArray} from "@chainsafe/ssz";
import {createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {
  BeaconStateFulu,
  BeaconStateView,
  IBeaconStateView,
  computeStartSlotAtEpoch,
  createBeaconStateView,
} from "@lodestar/state-transition";
import {phase0, ssz} from "@lodestar/types";
import {getBeaconStateApi} from "../../../../src/api/impl/beacon/state/index.js";
import * as stateUtils from "../../../../src/api/impl/beacon/state/utils.js";
import {getLodestarApi} from "../../../../src/api/impl/lodestar/index.js";
import {getProofApi} from "../../../../src/api/impl/proof/index.js";
import {getValidatorApi} from "../../../../src/api/impl/validator/index.js";
import {defaultApiOptions} from "../../../../src/api/options.js";
import {SyncState} from "../../../../src/sync/interface.js";
import {ApiTestModules, getApiTestModules} from "../../../utils/api.js";
import {createCachedBeaconStateTest} from "../../../utils/cachedBeaconState.js";
import {generateCachedElectraState, generateState, zeroProtoBlock} from "../../../utils/state.js";

const electraConfig = getConfig(ForkName.electra);

type Source = "bytes" | "view";

function mockStateResponse(state: IBeaconStateView, source: Source): void {
  vi.spyOn(stateUtils, "getStateResponseWithRegen").mockResolvedValue({
    state: source === "bytes" ? new Uint8Array(0) : state,
    executionOptimistic: false,
    finalized: true,
  });
}

function mockLoadOtherState(modules: ApiTestModules, ...loaded: IBeaconStateView[]): void {
  const headState = loaded[0];
  const loadOtherState = vi.spyOn(headState, "loadOtherState");
  for (const state of loaded) loadOtherState.mockReturnValueOnce(state);
  modules.chain.getHeadState.mockReturnValue(headState);
}

function electraStateView(): BeaconStateView {
  return new BeaconStateView(generateCachedElectraState());
}

function attestationInEpoch(state: IBeaconStateView, epoch: number): phase0.Attestation {
  const committees = state.getShufflingAtEpoch(epoch).committees;
  const slotInEpoch = committees.findIndex((slotCommittees) => slotCommittees[0].length > 0);
  const attestation = ssz.phase0.Attestation.defaultValue();
  attestation.data.slot = computeStartSlotAtEpoch(epoch) + slotInEpoch;
  attestation.aggregationBits = BitArray.fromSingleBit(committees[slotInEpoch][0].length, 0);
  return attestation;
}

function blockWithAttestations(attestations: phase0.Attestation[]): phase0.SignedBeaconBlock {
  const block = ssz.phase0.SignedBeaconBlock.defaultValue();
  block.message.body.attestations = attestations;
  return block;
}

describe("API handlers release states loaded from bytes", () => {
  afterEach(() => vi.restoreAllMocks());

  describe("getState", () => {
    it("releases the loaded state on success", async () => {
      const modules = getApiTestModules();
      const loaded = electraStateView();
      const release = vi.spyOn(loaded, "release");
      mockStateResponse(loaded, "bytes");
      mockLoadOtherState(modules, loaded);

      await getBeaconStateApi(modules).getStateFork({stateId: "finalized"});

      expect(release).toHaveBeenCalledOnce();
    });

    it("releases the loaded state when the handler throws", async () => {
      const modules = getApiTestModules();
      const loaded = electraStateView();
      const release = vi.spyOn(loaded, "release");
      mockStateResponse(loaded, "bytes");
      mockLoadOtherState(modules, loaded);

      await expect(
        getBeaconStateApi(modules).getStateRandao({stateId: "finalized", epoch: loaded.epoch + 1})
      ).rejects.toThrow("Requested epoch is out of range");

      expect(release).toHaveBeenCalledOnce();
    });

    it("does not release a state returned as a view", async () => {
      const modules = getApiTestModules();
      const state = electraStateView();
      const release = vi.spyOn(state, "release");
      mockStateResponse(state, "view");

      await getBeaconStateApi(modules).getStateFork({stateId: "head"});

      expect(release).not.toHaveBeenCalled();
    });
  });

  describe("getHistoricalSummaries", () => {
    it("releases the loaded state on success", async () => {
      const modules = getApiTestModules({config: electraConfig});
      const loaded = electraStateView();
      const release = vi.spyOn(loaded, "release");
      mockStateResponse(loaded, "bytes");
      mockLoadOtherState(modules, loaded);

      await getLodestarApi(modules).getHistoricalSummaries({stateId: "finalized"});

      expect(release).toHaveBeenCalledOnce();
    });

    it("releases the loaded state when the handler throws", async () => {
      const modules = getApiTestModules();
      const loaded = electraStateView();
      const release = vi.spyOn(loaded, "release");
      mockStateResponse(loaded, "bytes");
      mockLoadOtherState(modules, loaded);

      await expect(getLodestarApi(modules).getHistoricalSummaries({stateId: "finalized"})).rejects.toThrow(
        "Historical summaries are not supported before Capella"
      );

      expect(release).toHaveBeenCalledOnce();
    });

    it("does not release a state returned as a view", async () => {
      const modules = getApiTestModules({config: electraConfig});
      const state = electraStateView();
      const release = vi.spyOn(state, "release");
      mockStateResponse(state, "view");

      await getLodestarApi(modules).getHistoricalSummaries({stateId: "head"});

      expect(release).not.toHaveBeenCalled();
    });
  });

  describe("getAttesterSlashingsFromBlocks", () => {
    function twoEpochBlocks(): phase0.SignedBeaconBlock[] {
      const state = electraStateView();
      return [blockWithAttestations([attestationInEpoch(state, 0), attestationInEpoch(state, 1)])];
    }

    it("releases each loaded state before requesting the next epoch's state", async () => {
      const modules = getApiTestModules();
      const events: string[] = [];
      const loaded = [electraStateView(), electraStateView()];
      for (const [i, state] of loaded.entries()) {
        vi.spyOn(state, "release").mockImplementation(() => {
          events.push(`release ${i}`);
        });
      }
      let requests = 0;
      vi.spyOn(stateUtils, "getStateResponseWithRegen").mockImplementation(async () => {
        events.push(`request ${requests++}`);
        return {state: new Uint8Array(0), executionOptimistic: false, finalized: true};
      });
      mockLoadOtherState(modules, ...loaded);

      await getLodestarApi(modules).getAttesterSlashingsFromBlocks({signedBlocks: twoEpochBlocks()});

      expect(events).toEqual(["request 0", "release 0", "request 1", "release 1"]);
    });

    it("releases the loaded state when the handler throws", async () => {
      const modules = getApiTestModules();
      const loaded = electraStateView();
      const release = vi.spyOn(loaded, "release");
      vi.spyOn(loaded, "getShufflingAtEpoch").mockImplementation(() => {
        throw Error("shuffling unavailable");
      });
      mockStateResponse(loaded, "bytes");
      mockLoadOtherState(modules, loaded);

      await expect(
        getLodestarApi(modules).getAttesterSlashingsFromBlocks({signedBlocks: twoEpochBlocks()})
      ).rejects.toThrow("shuffling unavailable");

      expect(release).toHaveBeenCalledOnce();
    });

    it("does not release a state returned as a view", async () => {
      const modules = getApiTestModules();
      const state = electraStateView();
      const release = vi.spyOn(state, "release");
      mockStateResponse(state, "view");

      await getLodestarApi(modules).getAttesterSlashingsFromBlocks({signedBlocks: twoEpochBlocks()});

      expect(release).not.toHaveBeenCalled();
    });
  });

  describe("getProposerDuties", () => {
    const config = getConfig(ForkName.fulu);
    const currentEpoch = 3;
    const epoch = 1;

    let modules: ApiTestModules;

    beforeEach(() => {
      vi.useFakeTimers({now: 0});
      vi.advanceTimersByTime(computeStartSlotAtEpoch(currentEpoch) * config.SLOT_DURATION_MS);
      modules = getApiTestModules({clock: "real", config});
      modules.forkChoice.getHead.mockReturnValue(zeroProtoBlock);
      vi.spyOn(modules.sync, "state", "get").mockReturnValue(SyncState.Synced);
    });

    afterEach(() => vi.useRealTimers());

    function fuluStateView(stateEpoch: number): BeaconStateView {
      const state = generateState({slot: computeStartSlotAtEpoch(stateEpoch)}, config, true);
      (state as BeaconStateFulu).proposerLookahead = ssz.fulu.ProposerLookahead.toViewDU(
        Array.from({length: 2 * SLOTS_PER_EPOCH}, () => 0)
      );
      return new BeaconStateView(createCachedBeaconStateTest(state, config));
    }

    it("releases the loaded state on success", async () => {
      const loaded = fuluStateView(epoch);
      const release = vi.spyOn(loaded, "release");
      mockStateResponse(loaded, "bytes");
      mockLoadOtherState(modules, loaded);

      await getValidatorApi(defaultApiOptions, modules).getProposerDuties({epoch});

      expect(release).toHaveBeenCalledOnce();
    });

    it("releases the loaded state when its epoch does not match", async () => {
      const loaded = fuluStateView(epoch + 1);
      const release = vi.spyOn(loaded, "release");
      mockStateResponse(loaded, "bytes");
      mockLoadOtherState(modules, loaded);

      await expect(getValidatorApi(defaultApiOptions, modules).getProposerDuties({epoch})).rejects.toThrow(
        "does not match requested epoch"
      );

      expect(release).toHaveBeenCalledOnce();
    });

    it("does not release a state returned as a view", async () => {
      const state = fuluStateView(epoch);
      const release = vi.spyOn(state, "release");
      mockStateResponse(state, "view");

      await getValidatorApi(defaultApiOptions, modules).getProposerDuties({epoch});

      expect(release).not.toHaveBeenCalled();
    });
  });

  describe("getStateProof", () => {
    const descriptor = computeDescriptor([ssz.electra.BeaconState.getPathInfo(["slot"]).gindex]);

    it("releases the loaded state on success", async () => {
      const modules = getApiTestModules();
      const loaded = electraStateView();
      const release = vi.spyOn(loaded, "release");
      mockStateResponse(loaded, "bytes");
      mockLoadOtherState(modules, loaded);

      await getProofApi(defaultApiOptions, modules).getStateProof({stateId: "finalized", descriptor});

      expect(release).toHaveBeenCalledOnce();
    });

    it("releases the loaded state when the handler throws", async () => {
      const modules = getApiTestModules();
      const loaded = electraStateView();
      const release = vi.spyOn(loaded, "release");
      vi.spyOn(loaded, "createMultiProof").mockImplementation(() => {
        throw Error("proof failed");
      });
      mockStateResponse(loaded, "bytes");
      mockLoadOtherState(modules, loaded);

      await expect(
        getProofApi(defaultApiOptions, modules).getStateProof({stateId: "finalized", descriptor})
      ).rejects.toThrow("proof failed");

      expect(release).toHaveBeenCalledOnce();
    });

    it("does not release a state returned as a view", async () => {
      const modules = getApiTestModules();
      const state = electraStateView();
      const release = vi.spyOn(state, "release");
      mockStateResponse(state, "view");

      await getProofApi(defaultApiOptions, modules).getStateProof({stateId: "head", descriptor});

      expect(release).not.toHaveBeenCalled();
    });
  });

  describe("native state", () => {
    it("getEpochCommittees serves the committees of a loaded state, then releases it", async () => {
      const state = generateState({}, electraConfig, true);
      pubkeyCache.ensureCapacity(state.validators.length);
      const stateBytes = state.serialize();
      const headState = createBeaconStateView({
        nativeStateTransition: true,
        config: createBeaconConfig(electraConfig, state.genesisValidatorsRoot),
        stateBytes,
      });
      const loadOtherState = vi.spyOn(headState, "loadOtherState");
      const modules = getApiTestModules({config: electraConfig});
      modules.chain.getHeadState.mockReturnValue(headState);
      modules.chain.shufflingCache.get.mockResolvedValue(null);
      vi.spyOn(stateUtils, "getStateResponseWithRegen").mockResolvedValue({
        state: stateBytes,
        executionOptimistic: false,
        finalized: true,
      });

      const {data} = await getBeaconStateApi(modules).getEpochCommittees({stateId: "finalized", slot: state.slot});

      const committees = headState.getShufflingAtEpoch(headState.epoch).committees[state.slot % SLOTS_PER_EPOCH];
      expect(data).toEqual(
        committees.map((committee, index) => ({index, slot: state.slot, validators: Array.from(committee)}))
      );
      const loaded = loadOtherState.mock.results[0].value;
      expect(() => loaded.serialize()).toThrow("InvalidState");
    });
  });
});
