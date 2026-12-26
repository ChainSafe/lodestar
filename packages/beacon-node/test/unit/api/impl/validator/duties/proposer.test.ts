import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {routes} from "@lodestar/api";
import {getConfig} from "@lodestar/config/test-utils";
import {ForkName, MAX_EFFECTIVE_BALANCE, SLOTS_PER_EPOCH} from "@lodestar/params";
import {
  BeaconStateAllForks,
  BeaconStateFulu,
  BeaconStateView,
  computeAnchorCheckpoint,
} from "@lodestar/state-transition";
import {Slot, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {SYNC_TOLERANCE_EPOCHS} from "../../../../../../src/api/impl/utils.js";
import {getValidatorApi} from "../../../../../../src/api/impl/validator/index.js";
import {defaultApiOptions} from "../../../../../../src/api/options.js";
import {RegenCaller} from "../../../../../../src/chain/regen/index.js";
import {FAR_FUTURE_EPOCH} from "../../../../../../src/constants/index.js";
import {SyncState} from "../../../../../../src/sync/interface.js";
import {ApiTestModules, getApiTestModules} from "../../../../../utils/api.js";
import {createCachedBeaconStateTest} from "../../../../../utils/cachedBeaconState.js";
import {generateState, zeroProtoBlock} from "../../../../../utils/state.js";
import {generateValidators} from "../../../../../utils/validator.js";

describe("get proposers api impl", () => {
  // mainnet is post-Fulu; test the realistic deterministic-proposer-lookahead path
  const config = getConfig(ForkName.fulu);
  const currentEpoch = 2;
  const currentSlot = SLOTS_PER_EPOCH * currentEpoch;

  let api: ReturnType<typeof getValidatorApi>;
  let modules: ApiTestModules;
  let state: BeaconStateAllForks;
  let cachedState: ReturnType<typeof createCachedBeaconStateTest>;

  beforeEach(() => {
    vi.useFakeTimers({now: 0});
    vi.advanceTimersByTime(currentSlot * config.SLOT_DURATION_MS);
    modules = getApiTestModules({clock: "real", config});
    api = getValidatorApi(defaultApiOptions, modules);

    initializeState(currentSlot);

    modules.chain.getHeadStateAtCurrentEpoch.mockResolvedValue(new BeaconStateView(cachedState));
    modules.forkChoice.getHead.mockReturnValue(zeroProtoBlock);
    modules.forkChoice.getFinalizedBlock.mockReturnValue(zeroProtoBlock);
    modules.db.block.get.mockResolvedValue(ssz.fulu.SignedBeaconBlock.defaultValue());

    vi.spyOn(modules.sync, "state", "get").mockReturnValue(SyncState.Synced);
  });

  function initializeState(slot: Slot, proposers = Array.from({length: SLOTS_PER_EPOCH}, () => 0)): void {
    state = generateState(
      {
        slot,
        validators: generateValidators(25, {
          effectiveBalance: MAX_EFFECTIVE_BALANCE,
          activationEpoch: 0,
          exitEpoch: FAR_FUTURE_EPOCH,
        }),
        balances: Array.from({length: 25}, () => MAX_EFFECTIVE_BALANCE),
      },
      config
    );
    (state as BeaconStateFulu).proposerLookahead = ssz.fulu.ProposerLookahead.toViewDU([
      ...proposers,
      ...Array.from({length: SLOTS_PER_EPOCH}, () => 1),
    ]);
    cachedState = createCachedBeaconStateTest(state, config);

    vi.spyOn(cachedState.epochCtx, "getBeaconProposersNextEpoch");
    vi.spyOn(cachedState.epochCtx, "getBeaconProposers");
    vi.spyOn(cachedState.epochCtx, "getBeaconProposersPrevEpoch");
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([6000, 24000])(
    "uses the preparing slot for the lookahead when the requested duration is %i ms",
    async (nextDuration) => {
      const nextEpoch = currentEpoch + 1;
      const boundarySlot = nextEpoch * SLOTS_PER_EPOCH;
      initializeState(boundarySlot);
      modules.chain.regen.getCheckpointStateSync.mockReturnValue(new BeaconStateView(cachedState));
      modules.chain.getHeadStateAtEpoch.mockResolvedValue(new BeaconStateView(cachedState));
      vi.spyOn(config, "getForkName").mockImplementation((slot) =>
        slot < boundarySlot ? ForkName.fulu : ForkName.gloas
      );
      vi.spyOn(config, "getSlotDurationMs").mockImplementation((fork) =>
        fork === ForkName.fulu ? 12000 : nextDuration
      );

      vi.setSystemTime(boundarySlot * 12000 - 4001);
      await expect(api.getProposerDutiesV2({epoch: nextEpoch + 1})).rejects.toThrow("must not be more than 3");
      expect(modules.chain.regen.getCheckpointStateSync).not.toHaveBeenCalled();

      vi.setSystemTime(boundarySlot * 12000 - 3999);
      const result = await api.getProposerDutiesV2({epoch: nextEpoch + 1});
      expect(result.data).toEqual(
        Array.from({length: SLOTS_PER_EPOCH}, (_, i) =>
          expect.objectContaining({slot: (nextEpoch + 1) * SLOTS_PER_EPOCH + i})
        )
      );
      expect(modules.chain.regen.getCheckpointStateSync).toHaveBeenCalledWith({
        epoch: nextEpoch,
        rootHex: zeroProtoBlock.blockRoot,
      });
      expect(modules.chain.getHeadStateAtEpoch).toHaveBeenCalledWith(nextEpoch, RegenCaller.getDuties);

      vi.setSystemTime(boundarySlot * 12000 - 250);
      await api.getProposerDutiesV2({epoch: nextEpoch + 1});
      expect(modules.chain.getHeadStateAtEpoch).toHaveBeenLastCalledWith(nextEpoch, RegenCaller.getDuties);
      expect(modules.chain.getHeadStateAtEpoch).not.toHaveBeenCalledWith(nextEpoch + 1, RegenCaller.getDuties);
      const {data: currentProposers} = (await api.getProposerDutiesV2({epoch: currentEpoch})) as {
        data: routes.validator.ProposerDutyList;
      };
      expect(currentProposers.map((p) => p.slot)).toEqual(
        Array.from({length: SLOTS_PER_EPOCH}, (_, i) => currentEpoch * SLOTS_PER_EPOCH + i)
      );
    }
  );

  it("should raise error if node head is behind", async () => {
    vi.advanceTimersByTime((SYNC_TOLERANCE_EPOCHS * SLOTS_PER_EPOCH + 1) * config.SLOT_DURATION_MS);
    vi.spyOn(modules.sync, "state", "get").mockReturnValue(SyncState.SyncingHead);

    await expect(api.getProposerDutiesV2({epoch: 1})).rejects.toThrow("Node is syncing - headSlot 0 currentSlot 97");
  });

  it("should raise error if node is waiting for peers", async () => {
    vi.advanceTimersByTime((SYNC_TOLERANCE_EPOCHS * SLOTS_PER_EPOCH + 1) * config.SLOT_DURATION_MS);
    vi.spyOn(modules.sync, "state", "get").mockReturnValue(SyncState.WaitingForPeers);

    await expect(api.getProposerDutiesV2({epoch: 1})).rejects.toThrow("Node is syncing - waiting for peers");
  });

  it("should get proposers for current epoch", async () => {
    const {data: result} = (await api.getProposerDutiesV2({epoch: currentEpoch})) as {
      data: routes.validator.ProposerDutyList;
    };

    expect(result.length).toBe(SLOTS_PER_EPOCH);
    expect(cachedState.epochCtx.getBeaconProposers).toHaveBeenCalledOnce();
    expect(cachedState.epochCtx.getBeaconProposersNextEpoch).not.toHaveBeenCalled();
    expect(cachedState.epochCtx.getBeaconProposersPrevEpoch).not.toHaveBeenCalled();
    expect(result.map((p) => p.slot)).toEqual(
      Array.from({length: SLOTS_PER_EPOCH}, (_, i) => currentEpoch * SLOTS_PER_EPOCH + i)
    );
  });

  it("should get proposers for next epoch", async () => {
    const nextEpoch = currentEpoch + 1;
    const {data: result} = (await api.getProposerDutiesV2({epoch: nextEpoch})) as {
      data: routes.validator.ProposerDutyList;
    };

    expect(result.length).toBe(SLOTS_PER_EPOCH);
    expect(cachedState.epochCtx.getBeaconProposers).not.toHaveBeenCalled();
    expect(cachedState.epochCtx.getBeaconProposersNextEpoch).toHaveBeenCalledOnce();
    expect(cachedState.epochCtx.getBeaconProposersPrevEpoch).not.toHaveBeenCalled();
    expect(result.map((p) => p.slot)).toEqual(
      Array.from({length: SLOTS_PER_EPOCH}, (_, i) => nextEpoch * SLOTS_PER_EPOCH + i)
    );
  });

  // Regression #9380: v1 getProposerDuties for next epoch must not throw on the dependent root.
  // The requested-epoch decision slot is the last slot of the current epoch (in the future for a
  // head state), so it falls back to the state-epoch decision root (last block of previous epoch),
  // which is stable and, post-Fulu, identical to v2.
  it("should get v1 proposers for next epoch with stable dependent root", async () => {
    const nextEpoch = currentEpoch + 1;
    const v1 = (await api.getProposerDuties({epoch: nextEpoch})) as {meta: {dependentRoot: string}};
    const v2 = (await api.getProposerDutiesV2({epoch: nextEpoch})) as {meta: {dependentRoot: string}};

    const expected = toRootHex(new BeaconStateView(cachedState).getBlockRootAtSlot(currentSlot - 1));
    expect(v1.meta.dependentRoot).toBe(expected);
    expect(v2.meta.dependentRoot).toBe(expected);
  });

  it("should skip the genesis slot and use the genesis block root for v1 and v2", async () => {
    vi.setSystemTime(0);
    const proposers = Array.from({length: SLOTS_PER_EPOCH}, (_, i) => i % 3);
    initializeState(0, proposers);
    modules.chain.getHeadStateAtCurrentEpoch.mockResolvedValue(new BeaconStateView(cachedState));
    const genesisBlock = ssz.fulu.SignedBeaconBlock.defaultValue();
    genesisBlock.message.stateRoot = state.hashTreeRoot();
    modules.chain.getCanonicalBlockAtSlot.mockResolvedValue({
      block: genesisBlock,
      executionOptimistic: false,
      finalized: true,
    });

    const expected = proposers.slice(1).map((validatorIndex, i) => ({
      slot: i + 1,
      validatorIndex,
      pubkey: state.validators.getReadonly(validatorIndex).pubkey,
    }));
    const genesisRoot = toRootHex(computeAnchorCheckpoint(config, state).checkpoint.root);
    const results = {
      v1: await api.getProposerDuties({epoch: 0}),
      v2: await api.getProposerDutiesV2({epoch: 0}),
    };
    for (const [version, result] of Object.entries(results)) {
      const {data, meta} = result as {data: routes.validator.ProposerDutyList; meta: {dependentRoot: string}};
      expect(meta.dependentRoot, `${version} dependent root`).toBe(genesisRoot);
      expect(data, `${version} proposer duties`).toEqual(expected);
    }
  });

  it("should get v1 proposers for next epoch from a mid-epoch head state", async () => {
    vi.advanceTimersByTime(15 * config.SLOT_DURATION_MS);
    initializeState(currentSlot + 15);
    modules.chain.getHeadStateAtCurrentEpoch.mockResolvedValue(new BeaconStateView(cachedState));

    const v1 = (await api.getProposerDuties({epoch: currentEpoch + 1})) as {meta: {dependentRoot: string}};

    const expected = toRootHex(new BeaconStateView(cachedState).getBlockRootAtSlot(currentSlot - 1));
    expect(v1.meta.dependentRoot).toBe(expected);
  });

  it("should get proposers for historical epoch", async () => {
    const historicalEpoch = currentEpoch - 2;
    initializeState(currentSlot - 2 * SLOTS_PER_EPOCH + 1);
    modules.chain.getStateBySlot.mockResolvedValue({
      state: new BeaconStateView(cachedState),
      executionOptimistic: false,
      finalized: true,
    });

    const {data: result} = (await api.getProposerDutiesV2({epoch: historicalEpoch})) as {
      data: routes.validator.ProposerDutyList;
    };

    // Historical epoch 0 also excludes the genesis slot.
    expect(result.map((p) => p.slot)).toEqual(Array.from({length: SLOTS_PER_EPOCH - 1}, (_, i) => i + 1));
  });

  it("should raise error for more than one epoch in the future", async () => {
    await expect(api.getProposerDutiesV2({epoch: currentEpoch + 2})).rejects.toThrow(
      "Requested epoch 4 must not be more than 3, currentEpoch=2, v2=true"
    );
  });

  it("should have different proposer validator public keys for current and next epoch", async () => {
    const {data: currentProposers} = (await api.getProposerDutiesV2({epoch: currentEpoch})) as {
      data: routes.validator.ProposerDutyList;
    };
    const {data: nextProposers} = (await api.getProposerDutiesV2({epoch: currentEpoch + 1})) as {
      data: routes.validator.ProposerDutyList;
    };

    expect(currentProposers.map((p) => p.pubkey)).not.toEqual(nextProposers.map((p) => p.pubkey));
  });

  it("should get proposer validator indexes from the state lookahead", async () => {
    const {data: currentProposers} = (await api.getProposerDutiesV2({epoch: currentEpoch})) as {
      data: routes.validator.ProposerDutyList;
    };
    const {data: nextProposers} = (await api.getProposerDutiesV2({epoch: currentEpoch + 1})) as {
      data: routes.validator.ProposerDutyList;
    };

    expect(currentProposers.map((p) => p.validatorIndex)).toEqual(Array.from({length: SLOTS_PER_EPOCH}, () => 0));
    expect(nextProposers.map((p) => p.validatorIndex)).toEqual(Array.from({length: SLOTS_PER_EPOCH}, () => 1));
  });

  it("should have different proposer slots for current and next epoch", async () => {
    const {data: currentProposers} = (await api.getProposerDutiesV2({epoch: currentEpoch})) as {
      data: routes.validator.ProposerDutyList;
    };
    const {data: nextProposers} = (await api.getProposerDutiesV2({epoch: currentEpoch + 1})) as {
      data: routes.validator.ProposerDutyList;
    };

    expect(currentProposers.map((p) => p.slot)).not.toEqual(nextProposers.map((p) => p.slot));
  });
});
