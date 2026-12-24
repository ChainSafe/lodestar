import {describe, expect, it} from "vitest";
import {createChainForkConfig} from "@lodestar/config";
import {config as defaultConfig} from "@lodestar/config/default";
import {ForkName} from "@lodestar/params";
import {IBeaconStateView} from "@lodestar/state-transition";
import {Epoch, RootHex, ValidatorIndex} from "@lodestar/types";
import {ForkChoiceError, ForkChoiceErrorCode} from "../../../src/forkChoice/errors.js";
import {ForkChoice} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {genesisEpoch, gloasConfig, headSlot, makeStore, mockState, setup} from "./proposerHeadTestUtils.js";

/**
 * REORG_HEAD_WEIGHT_THRESHOLD is 20% of the per-slot committee weight. With 32 validators of 150
 * effective balance increments each and SLOTS_PER_EPOCH = 32 (mainnet preset), the threshold is:
 *   floor(floor((32 * 150) / 32) * 20 / 100) = floor(150 * 20 / 100) = 30
 */
const REORG_THRESHOLD = 30;

/** isHeadWeak is private; it is only reachable from getProposerHead / shouldApplyProposerBoost */
function isHeadWeak(forkChoice: ForkChoice, blockRoot: RootHex): boolean {
  return (forkChoice as unknown as {isHeadWeak(blockRoot: RootHex): boolean}).isHeadWeak(blockRoot);
}

describe("Forkchoice / isHeadWeak", () => {
  describe("pre-gloas", () => {
    it("is weak when the attester weight is below the threshold", () => {
      const {forkChoice, headRoot} = setup({isGloas: false, config: defaultConfig, headVotes: 10});
      expect(isHeadWeak(forkChoice, headRoot)).toBe(true);
    });

    it("is not weak when the attester weight reaches the threshold", () => {
      const {forkChoice, headRoot} = setup({isGloas: false, config: defaultConfig, headVotes: REORG_THRESHOLD});
      expect(isHeadWeak(forkChoice, headRoot)).toBe(false);
    });

    it("excludes proposer boost from the weight, per get_attestation_score", () => {
      const {forkChoice, headRoot} = setup({
        isGloas: false,
        config: defaultConfig,
        headVotes: 10,
        proposerBoost: {root: getBlockRoot(headSlot), score: BigInt(REORG_THRESHOLD) * 1_000_000_000n},
      });
      expect(isHeadWeak(forkChoice, headRoot)).toBe(true);
    });

    it("is weak when the threshold exceeds its weight by less than one increment", () => {
      const store = makeStore();
      store.justified.totalBalance += 1;
      const {forkChoice, headRoot} = setup({
        isGloas: false,
        config: defaultConfig,
        headVotes: REORG_THRESHOLD,
        store,
      });
      expect(isHeadWeak(forkChoice, headRoot)).toBe(true);
    });

    it("adds back the weight of equivocating validators in the block's committees", () => {
      // 10 attester votes is weak on its own, but 1 equivocating validator adds 150 back, clearing 30
      const store = makeStore({equivocatingIndices: new Set([0]), state: mockState()});
      const {forkChoice, headRoot} = setup({isGloas: false, config: defaultConfig, headVotes: 10, store});
      expect(isHeadWeak(forkChoice, headRoot)).toBe(false);
    });
  });

  describe("gloas", () => {
    it("excludes proposer boost from the weight, per get_attestation_score", () => {
      // In gloas, counting the boost would also be circular: get_weight() gates the boost on
      // should_apply_proposer_boost(), which calls this function.
      const {forkChoice, headRoot} = setup({
        isGloas: true,
        config: gloasConfig,
        headVotes: 10,
        proposerBoost: {root: getBlockRoot(headSlot), score: BigInt(REORG_THRESHOLD) * 1_000_000_000n},
      });
      expect(isHeadWeak(forkChoice, headRoot)).toBe(true);
    });

    it("is not weak when attester votes alone reach the threshold", () => {
      const {forkChoice, headRoot} = setup({isGloas: true, config: gloasConfig, headVotes: REORG_THRESHOLD});
      expect(isHeadWeak(forkChoice, headRoot)).toBe(false);
    });

    it("adds back the weight of equivocating validators in the block's committees", () => {
      // 10 attester votes is weak on its own, but 1 equivocating validator adds 150 back, clearing 30
      const store = makeStore({equivocatingIndices: new Set([0]), state: mockState()});
      const {forkChoice, headRoot} = setup({isGloas: true, config: gloasConfig, headVotes: 10, store});
      expect(isHeadWeak(forkChoice, headRoot)).toBe(false);
    });

    it("is weak when there are no equivocating validators to add back", () => {
      const store = makeStore({equivocatingIndices: new Set(), state: mockState()});
      const {forkChoice, headRoot} = setup({isGloas: true, config: gloasConfig, headVotes: 10, store});
      expect(isHeadWeak(forkChoice, headRoot)).toBe(true);
    });

    it("throws when the state needed for the add-back is unavailable", () => {
      // isHeadWeak only runs on the head, so the state is always cached
      const store = makeStore({equivocatingIndices: new Set([0]), state: null});
      const {forkChoice, headRoot} = setup({isGloas: true, config: gloasConfig, headVotes: 10, store});
      expect(() => isHeadWeak(forkChoice, headRoot)).toThrow(ForkChoiceError);
    });
  });

  describe("izar", () => {
    const izarConfig = createChainForkConfig({...gloasConfig, HEZE_FORK_EPOCH: 0, IZAR_FORK_EPOCH: 0});
    const izarState = (epoch: Epoch, core: ValidatorIndex[]): IBeaconStateView =>
      ({
        ...mockState(),
        forkName: ForkName.izar,
        epoch,
        getAttestingSet: (setEpoch: Epoch) => ({
          core: Uint32Array.from(setEpoch === genesisEpoch ? core : []),
          orbit: Uint32Array.of(),
        }),
      }) as IBeaconStateView;

    // Validator 0 equivocates, and its justified balance is zero
    function isHeadWeakWith(headState: IBeaconStateView, checkpointState: IBeaconStateView | null): boolean {
      const store = makeStore({equivocatingIndices: new Set([0])});
      store.justified.balances[0] = 0;
      store.stateGetter = ({checkpoint}) => (checkpoint ? checkpointState : headState);
      const {forkChoice, headRoot} = setup({isGloas: true, config: izarConfig, headVotes: 10, store});
      return isHeadWeak(forkChoice, headRoot);
    }

    it("adds back the weight of a slashed equivocator in the justified core", () => {
      expect(isHeadWeakWith(izarState(1, [0, 1]), null)).toBe(false);
    });

    it("does not add back the weight of an equivocator outside the justified core", () => {
      expect(isHeadWeakWith(izarState(1, [1]), null)).toBe(true);
    });

    it("reads the justified core from the checkpoint state once the head state no longer holds it", () => {
      expect(isHeadWeakWith(izarState(2, [1]), izarState(0, [0, 1]))).toBe(false);
      expect(isHeadWeakWith(izarState(2, [0, 1]), izarState(0, [1]))).toBe(true);
      expect(isHeadWeakWith(izarState(2, [0, 1]), null)).toBe(true);
    });
  });

  it("throws for a block that is not in fork choice", () => {
    const {forkChoice} = setup({isGloas: false, config: defaultConfig, headVotes: 10});
    const unknownRoot = getBlockRoot(headSlot + 100);

    expect(() => isHeadWeak(forkChoice, unknownRoot)).toThrow(
      new ForkChoiceError({code: ForkChoiceErrorCode.MISSING_PROTO_ARRAY_BLOCK, root: unknownRoot})
    );
  });
});
