import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {routes} from "@lodestar/api";
import {createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {ExecutionStatus} from "@lodestar/fork-choice";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {
  ATTESTING_SET_EPOCHS,
  FAR_FUTURE_EPOCH,
  ForkName,
  MAX_EFFECTIVE_BALANCE,
  SLOTS_PER_EPOCH,
} from "@lodestar/params";
import {BeaconStateView, IBeaconStateView, createBeaconStateView} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {toHex} from "@lodestar/utils";
import {getBeaconStateApi} from "../../../../../../src/api/impl/beacon/state/index.js";
import {ZERO_HASH} from "../../../../../../src/constants/index.js";
import {ApiTestModules, getApiTestModules} from "../../../../../utils/api.js";
import {generateCachedAltairState} from "../../../../../utils/state.js";
import {generateProtoBlock} from "../../../../../utils/typeGenerator.js";

describe("getStateValidators status filtering with ids", () => {
  let modules: ApiTestModules;
  let api: ReturnType<typeof getBeaconStateApi>;
  let state: BeaconStateView;

  beforeEach(() => {
    modules = getApiTestModules();
    api = getBeaconStateApi(modules);

    // Validators are active_ongoing (activationEpoch 0, exitEpoch FAR_FUTURE)
    state = new BeaconStateView(generateCachedAltairState());
    modules.forkChoice.getHead.mockReturnValue(
      generateProtoBlock({stateRoot: "0xaa", executionStatus: ExecutionStatus.Valid})
    );
    modules.forkChoice.getFinalizedCheckpoint.mockReturnValue({
      root: ZERO_HASH,
      rootHex: "0xbb",
      epoch: 0,
    });
    vi.spyOn(modules.chain.regen, "getStateSync").mockReturnValue(state);
  });

  it("returns active_ongoing validator when filtering by group status active with ids", async () => {
    const {data} = (await api.getStateValidators({
      stateId: "head",
      validatorIds: [0],
      statuses: ["active"],
    })) as {data: routes.beacon.ValidatorResponse[]};

    expect(data).toHaveLength(1);
    expect(data[0].index).toBe(0);
    expect(data[0].status).toBe("active_ongoing");
  });

  it("returns active_ongoing validator when filtering by fine-grained status with ids", async () => {
    const {data} = (await api.getStateValidators({
      stateId: "head",
      validatorIds: [0],
      statuses: ["active_ongoing"],
    })) as {data: routes.beacon.ValidatorResponse[]};

    expect(data).toHaveLength(1);
    expect(data[0].status).toBe("active_ongoing");
  });

  it("excludes active validator when filtering by unrelated group status with ids", async () => {
    const {data} = (await api.getStateValidators({
      stateId: "head",
      validatorIds: [0],
      statuses: ["pending"],
    })) as {data: routes.beacon.ValidatorResponse[]};

    expect(data).toHaveLength(0);
  });
});

describe("state validators by public key", () => {
  let modules: ApiTestModules;
  let api: ReturnType<typeof getBeaconStateApi>;
  let state: BeaconStateView;

  beforeEach(() => {
    modules = getApiTestModules();
    api = getBeaconStateApi(modules);
    state = new BeaconStateView(generateCachedAltairState());
    modules.forkChoice.getHead.mockReturnValue(
      generateProtoBlock({stateRoot: "0xaa", executionStatus: ExecutionStatus.Valid})
    );
    modules.forkChoice.getFinalizedCheckpoint.mockReturnValue({root: ZERO_HASH, rootHex: "0xbb", epoch: 0});
    vi.spyOn(modules.chain.regen, "getStateSync").mockReturnValue(state);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not select a validator whose record in the state has another key", async () => {
    // The cache is shared by all states, an Izar state of the node gave it the XMSS key of validator 1
    const xmssId = toHex(new Uint8Array([...new Uint8Array(8), ...new Uint8Array(40).fill(1)]));
    const {epochCtx} = state.cachedState;
    const getValidatorIndex = epochCtx.getValidatorIndex;
    vi.spyOn(epochCtx, "getValidatorIndex").mockImplementation((pubkey) =>
      toHex(pubkey) === xmssId ? 1 : getValidatorIndex.call(epochCtx, pubkey)
    );
    const blsId = toHex(state.getValidator(1).pubkey);

    const {data: validators} = (await api.getStateValidators({stateId: "head", validatorIds: [xmssId, blsId]})) as {
      data: routes.beacon.ValidatorResponse[];
    };
    expect(validators.map(({index, validator}) => [index, toHex(validator.pubkey)])).toEqual([[1, blsId]]);
    expect((await api.getStateValidatorBalances({stateId: "head", validatorIds: [xmssId]})).data).toEqual([]);
    expect((await api.postStateValidatorIdentities({stateId: "head", validatorIds: [xmssId]})).data).toEqual([]);
    await expect(api.getStateValidator({stateId: "head", validatorId: xmssId})).rejects.toMatchObject({
      statusCode: 404,
    });
  });
});

describe("state validators by public key on a native Izar state", () => {
  const config = createBeaconConfig(getConfig(ForkName.izar), ZERO_HASH);
  const xmssPubkey = (index: number): Uint8Array => new Uint8Array(40).fill(index + 1);
  const padded = (pubkey: Uint8Array): Uint8Array => new Uint8Array([...new Uint8Array(8), ...pubkey]);
  const toId = (pubkey: Uint8Array): string => toHex(padded(pubkey));

  function createIzarState(pubkeyOf: (index: number) => Uint8Array): IBeaconStateView {
    const state = ssz.izar.BeaconState.defaultValue();
    const epoch = 3;
    state.slot = epoch * SLOTS_PER_EPOCH + 3;
    state.fork = {currentVersion: config.IZAR_FORK_VERSION, epoch: 0, previousVersion: config.HEZE_FORK_VERSION};
    state.latestBlockHeader.slot = state.slot - 1;
    state.validators = Array.from({length: 16}, (_, i) => ({
      ...ssz.izar.Validator.defaultValue(),
      pubkey: pubkeyOf(i),
      effectiveBalance: MAX_EFFECTIVE_BALANCE,
      maxEffectiveBalance: MAX_EFFECTIVE_BALANCE,
      exitEpoch: FAR_FUTURE_EPOCH,
      withdrawableEpoch: FAR_FUTURE_EPOCH,
    }));
    state.balances = state.validators.map(() => MAX_EFFECTIVE_BALANCE);
    state.previousEpochParticipation = state.validators.map(() => 0);
    state.currentEpochParticipation = state.validators.map(() => 0);
    state.inactivityScores = state.validators.map(() => 0);
    for (let setEpoch = epoch - 1; setEpoch < epoch - 1 + ATTESTING_SET_EPOCHS; setEpoch++) {
      state.attestingSets[setEpoch % ATTESTING_SET_EPOCHS] = {
        epoch: setEpoch,
        core: state.validators.map((_, i) => i),
        orbit: [],
        orbitCandidateCount: 0,
      };
    }
    pubkeyCache.ensureCapacity(state.validators.length);
    return createBeaconStateView({
      nativeStateTransition: true,
      config,
      stateBytes: ssz.izar.BeaconState.serialize(state),
    });
  }

  it("selects the validator whose record in the state has the key", async () => {
    // The shared cache holds the BLS keys of a pre-Izar state and another branch's XMSS key for validator 1
    const blsId = toHex(new BeaconStateView(generateCachedAltairState()).getValidator(1).pubkey);
    const otherKey = new Uint8Array(40).fill(0x42);
    const state = createIzarState(xmssPubkey);
    createIzarState((i) => (i === 1 ? otherKey : xmssPubkey(i))).release();

    const modules = getApiTestModules();
    const api = getBeaconStateApi(modules);
    modules.forkChoice.getHead.mockReturnValue(
      generateProtoBlock({stateRoot: "0xaa", executionStatus: ExecutionStatus.Valid})
    );
    modules.forkChoice.getFinalizedCheckpoint.mockReturnValue({root: ZERO_HASH, rootHex: "0xbb", epoch: 0});
    vi.spyOn(modules.chain.regen, "getStateSync").mockReturnValue(state);
    const ids = [toId(xmssPubkey(1)), toId(otherKey), blsId];
    try {
      const {data: validators} = (await api.getStateValidators({stateId: "head", validatorIds: ids})) as {
        data: routes.beacon.ValidatorResponse[];
      };
      expect(validators.map(({index, validator}) => [index, toHex(validator.pubkey)])).toEqual([[1, ids[0]]]);
      const {data: active} = (await api.getStateValidators({stateId: "head", statuses: ["active"]})) as {
        data: routes.beacon.ValidatorResponse[];
      };
      expect(active.map(({index, validator}) => [index, toHex(validator.pubkey)])).toEqual(
        Array.from({length: 16}, (_, i) => [i, toId(xmssPubkey(i))])
      );
      expect((await api.getStateValidatorBalances({stateId: "head", validatorIds: ids})).data).toEqual([
        {index: 1, balance: MAX_EFFECTIVE_BALANCE},
      ]);
      expect((await api.postStateValidatorIdentities({stateId: "head", validatorIds: ids})).data).toEqual([
        {index: 1, pubkey: padded(xmssPubkey(1)), activationEpoch: 0},
      ]);
      const {data: validator} = (await api.getStateValidator({stateId: "head", validatorId: ids[0]})) as {
        data: routes.beacon.ValidatorResponse;
      };
      expect(validator.index).toBe(1);
      for (const id of ids.slice(1)) {
        await expect(api.getStateValidator({stateId: "head", validatorId: id}), id).rejects.toMatchObject({
          statusCode: 404,
        });
      }
    } finally {
      state.release();
    }
  });
});
