import {describe, expect, it, vi} from "vitest";
import {createChainForkConfig} from "@lodestar/config";
import {config as defaultConfig} from "@lodestar/config/default";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {RequestErrorCode, ResponseIncoming} from "@lodestar/reqresp";
import {sszTypesFor} from "@lodestar/types";
import {collectExecutionPayloadEnvelopes} from "../../../../src/network/reqresp/utils/collectExecutionPayloadEnvelopes.js";
import {SerializedCache} from "../../../../src/util/serializedCache.js";

describe("beacon-node / network / reqresp / utils / collectExecutionPayloadEnvelopes", () => {
  const config = createChainForkConfig({...defaultConfig, FULU_FORK_EPOCH: 0, GLOAS_FORK_EPOCH: 1, HEZE_FORK_EPOCH: 2});
  const gloasSlot = 2 * SLOTS_PER_EPOCH - 1;
  const hezeSlot = 2 * SLOTS_PER_EPOCH;

  function collect(slot: number, fork: ForkName.gloas | ForkName.heze) {
    const type = sszTypesFor(fork).SignedExecutionPayloadEnvelope;
    const envelope = type.defaultValue();
    envelope.message.payload.slotNumber = slot;
    const data = type.serialize(envelope);
    const onInvalidResponse = vi.fn();
    const serializedCache = new SerializedCache();
    const cacheSet = vi.spyOn(serializedCache, "set");
    async function* source(): AsyncIterable<ResponseIncoming> {
      yield {data, fork, protocolVersion: 1};
    }
    const envelopes = collectExecutionPayloadEnvelopes(config, source(), 1, serializedCache, onInvalidResponse);
    return {envelope, data, envelopes, cacheSet, onInvalidResponse};
  }

  it.each([
    {slot: gloasSlot, fork: ForkName.gloas as const},
    {slot: hezeSlot, fork: ForkName.heze as const},
  ])("returns a $fork envelope of slot $slot", async ({slot, fork}) => {
    const {envelope, data, envelopes, cacheSet, onInvalidResponse} = collect(slot, fork);
    await expect(envelopes).resolves.toEqual([envelope]);
    expect(cacheSet).toHaveBeenCalledExactlyOnceWith(envelope, data);
    expect(onInvalidResponse).not.toHaveBeenCalled();
  });

  it.each([
    {slot: gloasSlot, fork: ForkName.heze as const},
    {slot: hezeSlot, fork: ForkName.gloas as const},
  ])("rejects a $fork envelope of slot $slot, which is in the other fork", async ({slot, fork}) => {
    const {envelopes, cacheSet, onInvalidResponse} = collect(slot, fork);
    await expect(envelopes).rejects.toMatchObject({type: {code: RequestErrorCode.INVALID_RESPONSE_SSZ}});
    expect(cacheSet).not.toHaveBeenCalled();
    expect(onInvalidResponse).toHaveBeenCalledOnce();
  });
});
