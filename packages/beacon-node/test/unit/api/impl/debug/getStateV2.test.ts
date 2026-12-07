import {afterEach, describe, expect, it, vi} from "vitest";
import {BeaconStateView} from "@lodestar/state-transition";
import * as stateUtils from "../../../../../src/api/impl/beacon/state/utils.js";
import {getDebugApi} from "../../../../../src/api/impl/debug/index.js";
import {ClockEvent} from "../../../../../src/util/clock.js";
import {ClockStopped} from "../../../../mocks/clock.js";
import {getApiTestModules} from "../../../../utils/api.js";
import {generateCachedState} from "../../../../utils/state.js";

describe("getStateV2", () => {
  afterEach(() => vi.restoreAllMocks());

  it("shares SSZ bytes by resolved root within a slot and refreshes metadata on a hit", async () => {
    const clock = new ClockStopped(0);
    const modules = getApiTestModules();
    Object.assign(modules.chain, {clock});
    const api = getDebugApi(modules);
    const cachedState = generateCachedState();
    const first = new BeaconStateView(cachedState);
    const sameRoot = new BeaconStateView(cachedState.clone());
    const serialize = vi.spyOn(first, "serialize");
    const serializeSameRoot = vi.spyOn(sameRoot, "serialize");
    const resolve = vi.spyOn(stateUtils, "getStateResponseWithRegen");
    resolve.mockResolvedValue({state: first, executionOptimistic: true, finalized: false});

    const [a, b] = await Promise.all([
      api.getStateV2({stateId: "head"}, {returnBytes: true}),
      api.getStateV2({stateId: "head"}, {returnBytes: true}),
    ]);
    expect(serialize).toHaveBeenCalledTimes(1);
    expect(b.data).toBe(a.data);

    resolve.mockResolvedValue({state: sameRoot, executionOptimistic: false, finalized: true});
    const finalized = await api.getStateV2({stateId: "finalized"}, {returnBytes: true});
    expect(finalized.data).toBe(a.data);
    expect(finalized.meta).toMatchObject({executionOptimistic: false, finalized: true});
    expect(serializeSameRoot).toHaveBeenCalledTimes(0);

    clock.emit(ClockEvent.slot, 1);
    await api.getStateV2({stateId: "finalized"}, {returnBytes: true});
    expect(serializeSameRoot).toHaveBeenCalledTimes(1);
  });

  it("replaces a cached state when the head changes at the same slot", async () => {
    const modules = getApiTestModules();
    Object.assign(modules.chain, {clock: new ClockStopped(0)});
    const api = getDebugApi(modules);
    const state = generateCachedState();
    const first = new BeaconStateView(state);
    const replacementState = state.clone();
    replacementState.latestBlockHeader.proposerIndex++;
    const replacement = new BeaconStateView(replacementState);
    const serialize = vi.spyOn(first, "serialize").mockReturnValue(Uint8Array.of(1));
    const replacementBytes = Uint8Array.of(2);
    vi.spyOn(replacement, "serialize").mockReturnValue(replacementBytes);
    const resolve = vi.spyOn(stateUtils, "getStateResponseWithRegen");
    const meta = {executionOptimistic: false, finalized: false};
    resolve.mockResolvedValueOnce({state: first, ...meta});
    resolve.mockResolvedValueOnce({state: replacement, ...meta});
    resolve.mockResolvedValueOnce({state: first, ...meta});

    const read = () => api.getStateV2({stateId: "head"}, {returnBytes: true});
    const a = await read();
    const b = await read();
    expect(b.data).toBe(replacementBytes);
    expect(b.data).not.toEqual(a.data);
    expect((await read()).data).toEqual(a.data);
    expect(serialize).toHaveBeenCalledTimes(2);
  });
});
