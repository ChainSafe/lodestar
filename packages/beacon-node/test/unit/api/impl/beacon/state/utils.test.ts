import {Mock, describe, expect, it, vi} from "vitest";
import {toHexString} from "@chainsafe/ssz";
import {ExecutionStatus, IForkChoice} from "@lodestar/fork-choice";
import {SLOTS_PER_EPOCH, SLOTS_PER_HISTORICAL_ROOT} from "@lodestar/params";
import {BeaconStateView, IBeaconStateViewGloas} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {
  filterStateValidatorsByStatus,
  getBuilderIndexByPubkey,
  getStateBuilderIndex,
  getStateResponseWithRegen,
  getStateValidatorIndex,
  resolveStateId,
} from "../../../../../../src/api/impl/beacon/state/utils.js";
import {NodeIsSyncing, ValidationError} from "../../../../../../src/api/impl/errors.js";
import {ArchiveStore} from "../../../../../../src/chain/archiveStore/archiveStore.js";
import {BeaconChain, IBeaconChain} from "../../../../../../src/chain/index.js";
import {IBeaconSync, SyncState} from "../../../../../../src/sync/index.js";
import {generateCachedAltairState} from "../../../../../utils/state.js";

describe("beacon state api utils", () => {
  describe("resolveStateId", () => {
    const forkChoice = {} as IForkChoice;

    it("should lowercase a state root", () => {
      expect(resolveStateId(forkChoice, `0x${"aB".repeat(32)}`)).toBe(`0x${"ab".repeat(32)}`);
    });

    it.each(["0x", "0x12", `0x${"zz".repeat(32)}`, `0x${"ab".repeat(33)}`, "foo"])(
      "should reject the invalid state id %s",
      (stateId) => {
        expect(() => resolveStateId(forkChoice, stateId)).toThrow(ValidationError);
      }
    );
  });

  describe("getStateValidatorIndex", () => {
    const state = new BeaconStateView(generateCachedAltairState());
    const pubkeyCache = state.cachedState.epochCtx.pubkeyCache;

    it("should return valid: false on invalid input", () => {
      // "invalid validator id number"
      expect(getStateValidatorIndex("foo", state, pubkeyCache).valid).toBe(false);
      // "invalid hex"
      expect(getStateValidatorIndex("0xfoo", state, pubkeyCache).valid).toBe(false);
      // "negative validator index"
      expect(getStateValidatorIndex("-1", state, pubkeyCache).valid).toBe(false);
      expect(getStateValidatorIndex(-1, state, pubkeyCache).valid).toBe(false);
    });

    it("should return valid: false on validator indices / pubkeys not in the state", () => {
      // "validator id not in state"
      expect(getStateValidatorIndex(String(state.validatorCount), state, pubkeyCache).valid).toBe(false);
      // "validator pubkey not in state"
      expect(
        getStateValidatorIndex(
          "0xa99af0913a2834ef4959637e8d7c4e17f0b63adc587d36ab43510452db3102d0771a4554ea4118a33913827d5ee80b76",
          state,
          pubkeyCache
        ).valid
      ).toBe(false);
    });

    it("should return valid: true on validator indices / pubkeys in the state", () => {
      const index = state.validatorCount - 1;
      const resp1 = getStateValidatorIndex(String(index), state, pubkeyCache);
      if (resp1.valid) {
        expect(resp1.validatorIndex).toBe(index);
      } else {
        expect.fail("validator index should be found - validator index as string input");
      }
      const resp2 = getStateValidatorIndex(index, state, pubkeyCache);
      if (resp2.valid) {
        expect(resp2.validatorIndex).toBe(index);
      } else {
        expect.fail("validator index should be found - validator index as number input");
      }
      const pubkey = state.getValidator(index).pubkey;
      const resp3 = getStateValidatorIndex(pubkey, state, pubkeyCache);
      if (resp3.valid) {
        expect(resp3.validatorIndex).toBe(index);
      } else {
        expect.fail("validator index should be found - Uint8Array input");
      }
      const resp4 = getStateValidatorIndex(toHexString(pubkey), state, pubkeyCache);
      if (resp4.valid) {
        expect(resp4.validatorIndex).toBe(index);
      } else {
        expect.fail("validator index should be found - Uint8Array input");
      }
    });

    it("should find a validator that is not in the pubkey cache", () => {
      const index = state.validatorCount - 1;
      const {pubkey} = state.getValidator(index);
      const smallerCache = {size: index - 1, getIndex: () => null} as unknown as typeof pubkeyCache;
      expect(getStateValidatorIndex(pubkey, state, smallerCache)).toEqual({valid: true, validatorIndex: index});
      expect(getStateValidatorIndex(new Uint8Array(48), state, smallerCache).valid).toBe(false);
      const statuses = ["active", "pending", "exited", "withdrawal"];
      const validators = filterStateValidatorsByStatus(statuses, state, smallerCache, 0);
      expect(validators.map((validator) => validator.index)).toEqual([index - 1, index]);
    });
  });

  describe("getStateBuilderIndex", () => {
    const builders = Array.from({length: 4}, (_, i) => ({
      ...ssz.gloas.Builder.defaultValue(),
      pubkey: new Uint8Array(48).fill(i + 1),
    }));
    const getBuilder = vi.fn((index: number) => builders[index]);
    const state = {getBuilder, getBuildersLength: () => builders.length} as unknown as IBeaconStateViewGloas;

    it("should resolve builder indices and pubkeys", () => {
      const getBuilderIndexByPubkeyMap = () => getBuilderIndexByPubkey(state);
      expect(getStateBuilderIndex("2", state, getBuilderIndexByPubkeyMap)).toEqual({valid: true, builderIndex: 2});
      expect(getStateBuilderIndex(toHexString(builders[3].pubkey), state, getBuilderIndexByPubkeyMap)).toEqual({
        valid: true,
        builderIndex: 3,
      });
      expect(getStateBuilderIndex(builders[0].pubkey, state, getBuilderIndexByPubkeyMap)).toEqual({
        valid: true,
        builderIndex: 0,
      });
    });

    it("should return valid: false on builder indices / pubkeys not in the state", () => {
      const getBuilderIndexByPubkeyMap = () => getBuilderIndexByPubkey(state);
      expect(getStateBuilderIndex(String(builders.length), state, getBuilderIndexByPubkeyMap).valid).toBe(false);
      expect(getStateBuilderIndex(new Uint8Array(48).fill(9), state, getBuilderIndexByPubkeyMap).valid).toBe(false);
      expect(getStateBuilderIndex("0xfoo", state, getBuilderIndexByPubkeyMap).valid).toBe(false);
    });

    it("should read each builder once to resolve many pubkeys", () => {
      getBuilder.mockClear();
      const builderIndexByPubkey = getBuilderIndexByPubkey(state);
      for (const [i, builder] of builders.entries()) {
        expect(
          getStateBuilderIndex(builder.pubkey, state, () => builderIndexByPubkey),
          `builder ${i}`
        ).toEqual({valid: true, builderIndex: i});
      }
      expect(getBuilder).toHaveBeenCalledTimes(builders.length);
    });
  });

  describe("getStateResponseWithRegen", () => {
    // Node far behind head and syncing. Chain getters return a dummy response so the resolved
    // "already-available" state ids don't blow up; the regen paths are never reached in these tests.
    const servedResponse = {state: {}, executionOptimistic: false, finalized: false};
    const syncingChain = {
      clock: {currentSlot: 10 * SLOTS_PER_EPOCH},
      forkChoice: {
        getHead: () => ({slot: 0, stateRoot: "0x00"}),
        getBlockHexDefaultStatus: () => null,
        getFinalizedCheckpoint: () => ({rootHex: "0x00", epoch: 0}),
        getJustifiedCheckpoint: () => ({rootHex: "0x00", epoch: 0}),
        getFinalizedBlock: () => ({slot: 0}),
      },
      regen: {getStateSync: () => servedResponse.state},
      getStateByStateRoot: () => Promise.resolve(servedResponse),
      getStateOrBytesByCheckpoint: () => Promise.resolve(servedResponse),
      getStateBySlot: () => Promise.resolve(servedResponse),
      getHistoricalStateBySlot: () => Promise.resolve(servedResponse),
    } as unknown as IBeaconChain;
    const sync = {state: SyncState.SyncingFinalized} as unknown as IBeaconSync;

    it("throws NodeIsSyncing for a regen-triggering slot while the node is behind and syncing", async () => {
      // notWhileSyncing runs before any regen, so a minimal clock/forkChoice/sync mock is enough
      await expect(getStateResponseWithRegen(syncingChain, sync, 5 * SLOTS_PER_EPOCH)).rejects.toThrow(NodeIsSyncing);
    });

    it("throws NodeIsSyncing for a regen-triggering slot while the node is waiting for peers", async () => {
      const waitingForPeers = {state: SyncState.WaitingForPeers} as unknown as IBeaconSync;
      await expect(getStateResponseWithRegen(syncingChain, waitingForPeers, 5 * SLOTS_PER_EPOCH)).rejects.toThrow(
        NodeIsSyncing
      );
    });

    it("serves a regen-triggering slot while stalled within the block-root window only", async () => {
      const stalled = {state: SyncState.Stalled} as unknown as IBeaconSync;
      await expect(getStateResponseWithRegen(syncingChain, stalled, 5 * SLOTS_PER_EPOCH)).resolves.toBe(servedResponse);

      const pastWindowChain = {
        ...syncingChain,
        clock: {currentSlot: SLOTS_PER_HISTORICAL_ROOT - SLOTS_PER_EPOCH},
      } as IBeaconChain;
      await expect(getStateResponseWithRegen(pastWindowChain, stalled, 5 * SLOTS_PER_EPOCH)).rejects.toThrow(
        NodeIsSyncing
      );
    });

    it("serves head/finalized/justified/genesis while syncing (no regen wedge risk)", async () => {
      for (const stateId of ["head", "finalized", "justified", "genesis"] as const) {
        await expect(getStateResponseWithRegen(syncingChain, sync, stateId), stateId).resolves.toBeDefined();
      }
    });

    it.each([5 * SLOTS_PER_EPOCH, "genesis"])(
      "returns a 404 for state id %s before the finalized block without --serveHistoricalState",
      async (stateId) => {
        const forkChoice = {
          getHead: () => ({slot: 10 * SLOTS_PER_EPOCH}),
          getFinalizedBlock: () => ({slot: 8 * SLOTS_PER_EPOCH}),
        };
        const chain = {
          clock: {currentSlot: 10 * SLOTS_PER_EPOCH},
          forkChoice,
          opts: {serveHistoricalState: false},
          archiveStore: {
            chain: {forkChoice},
            getHistoricalStateBySlot: ArchiveStore.prototype.getHistoricalStateBySlot,
          },
          getHistoricalStateBySlot: BeaconChain.prototype.getHistoricalStateBySlot,
        } as unknown as IBeaconChain;
        const synced = {state: SyncState.Synced} as unknown as IBeaconSync;

        await expect(getStateResponseWithRegen(chain, synced, stateId)).rejects.toMatchObject({
          statusCode: 404,
          message: expect.stringContaining("--serveHistoricalState"),
        });
      }
    );
  });

  describe("getStateResponseWithRegen finalized checkpoint slot", () => {
    const finalizedCheckpoint = {epoch: 8, rootHex: "0xaa"};
    const startSlot = finalizedCheckpoint.epoch * SLOTS_PER_EPOCH;
    const sync = {state: SyncState.Synced} as unknown as IBeaconSync;
    const regenResponse = {state: {slot: startSlot}, executionOptimistic: false, finalized: false};

    function getChain(state: unknown, finalizedBlockSlot: number): {chain: IBeaconChain; getStateBySlot: Mock} {
      const getStateBySlot = vi.fn().mockResolvedValue(regenResponse);
      const chain = {
        clock: {currentSlot: startSlot + 4 * SLOTS_PER_EPOCH},
        forkChoice: {
          getHead: () => ({slot: startSlot + 4 * SLOTS_PER_EPOCH}),
          getFinalizedCheckpoint: () => finalizedCheckpoint,
          getFinalizedBlock: () => ({slot: finalizedBlockSlot}),
        },
        getStateOrBytesByCheckpoint: async (checkpoint: unknown) =>
          checkpoint === finalizedCheckpoint && state ? {state, executionOptimistic: false, finalized: true} : null,
        getStateBySlot,
      } as unknown as IBeaconChain;
      return {chain, getStateBySlot};
    }

    it.each([
      ["has a block", startSlot],
      ["is empty", startSlot - 1],
    ])("serves the same state as finalized from disk if the slot %s", async (_, finalizedBlockSlot) => {
      const stateBytes = ssz.phase0.BeaconState.serialize({...ssz.phase0.BeaconState.defaultValue(), slot: startSlot});
      const {chain, getStateBySlot} = getChain(stateBytes, finalizedBlockSlot);

      for (const stateId of [startSlot, "finalized"]) {
        const res = await getStateResponseWithRegen(chain, sync, stateId);
        expect(res.state).toBe(stateBytes);
        expect(res.finalized).toBe(true);
      }
      expect(getStateBySlot).not.toHaveBeenCalled();
    });

    it.each([
      ["is not available", null],
      ["is an anchor state from an earlier slot", {slot: startSlot - 1}],
    ])("uses regen if the checkpoint state %s", async (_, state) => {
      const {chain, getStateBySlot} = getChain(state, startSlot - 1);

      expect(await getStateResponseWithRegen(chain, sync, startSlot)).toBe(regenResponse);
      expect(getStateBySlot).toHaveBeenCalledWith(startSlot, {allowRegen: true});
    });
  });

  describe("getStateResponseWithRegen head", () => {
    const head = {slot: 15902, blockRoot: "0xcc", stateRoot: "0xaa", executionStatus: ExecutionStatus.Valid};
    const headPostState = {epoch: 496, slot: 15902};
    // Anchor state at the epoch boundary after the head block, slots 15903-15904 skipped
    const anchorState = {epoch: 497, slot: 15904};
    const sync = {state: SyncState.Synced} as unknown as IBeaconSync;

    function getChain(
      cachedState: unknown,
      headExecutionStatus = ExecutionStatus.Valid
    ): {chain: IBeaconChain; getHeadState: Mock} {
      const getHeadState = vi.fn(() => anchorState);
      const chain = {
        forkChoice: {
          getHead: () => ({...head, executionStatus: headExecutionStatus}),
          getBlockHexDefaultStatus: (blockRoot: string) => (blockRoot === head.blockRoot ? head : null),
          getFinalizedCheckpoint: () => ({rootHex: "0xbb", epoch: 497}),
        },
        regen: {getStateSync: (stateRoot: string) => (stateRoot === head.stateRoot ? cachedState : null)},
        getHeadState,
      } as unknown as IBeaconChain;
      return {chain, getHeadState};
    }

    it("serves the head block's post-state from the block state cache", async () => {
      const {chain, getHeadState} = getChain(headPostState);
      const res = await getStateResponseWithRegen(chain, sync, "head");
      expect(res.state).toBe(headPostState);
      expect(res.finalized).toBe(true);
      expect(res.executionOptimistic).toBe(false);
      expect(getHeadState).not.toHaveBeenCalled();
    });

    it("reports the status of the payload the head block builds on, not of a FULL head", async () => {
      const {chain} = getChain(headPostState, ExecutionStatus.Syncing);
      const res = await getStateResponseWithRegen(chain, sync, "head");
      expect(res.executionOptimistic).toBe(false);
    });

    it("falls back to the closest head state if the head block's post-state is not cached (anchor at skipped boundary slot)", async () => {
      const {chain, getHeadState} = getChain(null);
      const res = await getStateResponseWithRegen(chain, sync, "head");
      expect(res.state).toBe(anchorState);
      expect(res.finalized).toBe(true);
      expect(getHeadState).toHaveBeenCalledOnce();
    });
  });
});
