import {afterEach, describe, expect, it, vi} from "vitest";
import {getConfig} from "@lodestar/config/test-utils";
import {ForkName} from "@lodestar/params";
import {IBeaconStateView} from "@lodestar/state-transition";
import {getValidatorApi} from "../../../../../../src/api/impl/validator/index.js";
import {defaultApiOptions} from "../../../../../../src/api/options.js";
import {getApiTestModules} from "../../../../../utils/api.js";
import {zeroProtoBlock} from "../../../../../utils/state.js";

describe("get sync committee duties api impl", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("skips unknown validator indices and returns duties for known indices", async () => {
    vi.useFakeTimers({now: 0});
    const config = getConfig(ForkName.fulu);
    const pubkeys = [new Uint8Array(48).fill(1), new Uint8Array(48).fill(2)];
    const modules = getApiTestModules({clock: "real", config, genesisTime: 0});
    const state = {
      forkName: ForkName.fulu,
      validatorCount: pubkeys.length,
      getValidator: (i: number) => ({pubkey: pubkeys[i]}),
      getIndexedSyncCommitteeAtEpoch: () => ({
        validatorIndices: Uint32Array.from([0]),
        validatorIndexMap: new Map([[0, [0, 3]]]),
      }),
    } as unknown as IBeaconStateView;
    modules.chain.getHeadState.mockReturnValue(state);
    modules.forkChoice.getHead.mockReturnValue(zeroProtoBlock);

    const api = getValidatorApi(defaultApiOptions, modules);
    const mixed = await api.getSyncCommitteeDuties({epoch: 0, indices: [0, 1, 2]});
    expect(mixed.data, "mixed known and unknown indices").toEqual([
      {pubkey: pubkeys[0], validatorIndex: 0, validatorSyncCommitteeIndices: [0, 3]},
    ]);
    expect((await api.getSyncCommitteeDuties({epoch: 0, indices: [2]})).data, "all unknown indices").toEqual([]);
  });
});
