import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {ForkName, SYNC_COMMITTEE_SIZE} from "@lodestar/params";
import {altair, ssz} from "@lodestar/types";
import {BitArray} from "@chainsafe/ssz";
import {RequiredSelective} from "@lodestar/utils";
import {LightClientErrorCode} from "../../../../src/chain/errors/lightClientError.js";
import {IBeaconChain} from "../../../../src/chain/index.js";
import {validateLightClientFinalityUpdate} from "../../../../src/chain/validation/lightClientFinalityUpdate.js";
import {getMockedBeaconChain} from "../../../mocks/mockedBeaconChain.js";

describe("Light Client Finality Update validation", () => {
  const afterEachCallbacks: (() => Promise<void> | void)[] = [];
  const config = createChainForkConfig({
    ...defaultChainConfig,
    ALTAIR_FORK_EPOCH: 1,
    BELLATRIX_FORK_EPOCH: 3,
    CAPELLA_FORK_EPOCH: Infinity,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(async () => {
    vi.clearAllTimers();
    while (afterEachCallbacks.length > 0) {
      const callback = afterEachCallbacks.pop();
      if (callback) await callback();
    }
  });

  function mockChain(): RequiredSelective<IBeaconChain, "lightClientServer"> {
    const chain = getMockedBeaconChain();
    return chain;
  }

  it("should return invalid - finality update already forwarded", async () => {
    const lightclientFinalityUpdate: altair.LightClientFinalityUpdate =
      ssz.altair.LightClientFinalityUpdate.defaultValue();
    lightclientFinalityUpdate.finalizedHeader.beacon.slot = 2;

    const chain = mockChain();
    vi.spyOn(chain.lightClientServer, "getLatestForwardedFinality").mockReturnValue({
      slot: lightclientFinalityUpdate.finalizedHeader.beacon.slot + 1,
      hasSupermajority: false,
    });

    expect(() => {
      validateLightClientFinalityUpdate(config, chain, lightclientFinalityUpdate);
    }).toThrow(LightClientErrorCode.FINALITY_UPDATE_ALREADY_FORWARDED);
  });

  it("should return invalid - finality update received too early", async () => {
    const lightClientFinalityUpdate: altair.LightClientFinalityUpdate =
      ssz.altair.LightClientFinalityUpdate.defaultValue();
    lightClientFinalityUpdate.finalizedHeader.beacon.slot = 2;
    lightClientFinalityUpdate.signatureSlot = 4;

    const chain = mockChain();
    vi.spyOn(chain.lightClientServer, "getLatestForwardedFinality").mockReturnValue({
      slot: 1,
      hasSupermajority: false,
    });

    // make update too early
    vi.spyOn(chain.clock, "msFromSlot").mockReturnValue(0);

    expect(() => {
      validateLightClientFinalityUpdate(config, chain, lightClientFinalityUpdate);
    }).toThrow(LightClientErrorCode.FINALITY_UPDATE_RECEIVED_TOO_EARLY);
  });

  it("should return invalid - finality update not matching local", async () => {
    const lightClientFinalityUpdate: altair.LightClientFinalityUpdate =
      ssz.altair.LightClientFinalityUpdate.defaultValue();
    lightClientFinalityUpdate.finalizedHeader.beacon.slot = 42;
    lightClientFinalityUpdate.attestedHeader.beacon.slot = lightClientFinalityUpdate.finalizedHeader.beacon.slot + 1;

    const chain = mockChain();
    vi.spyOn(chain.lightClientServer, "getLatestForwardedFinality").mockReturnValue({
      slot: 41,
      hasSupermajority: false,
    });

    // make lightclientserver return another update with different value from gossiped
    vi.spyOn(chain.lightClientServer, "getFinalityUpdate").mockImplementation(() => {
      const defaultValue = ssz.altair.LightClientFinalityUpdate.defaultValue();
      defaultValue.finalizedHeader.beacon.slot = 41;
      return defaultValue;
    });

    // make update not too early
    vi.spyOn(chain.clock, "msFromSlot").mockReturnValue(config.getSyncMessageDueMs(ForkName.altair) + 1000);

    expect(() => {
      validateLightClientFinalityUpdate(config, chain, lightClientFinalityUpdate);
    }).toThrow(LightClientErrorCode.FINALITY_UPDATE_NOT_MATCHING_LOCAL);
  });

  it("should return invalid - not matching local when no local finality update yet", async () => {
    const lightClientFinalityUpdate: altair.LightClientFinalityUpdate =
      ssz.altair.LightClientFinalityUpdate.defaultValue();
    lightClientFinalityUpdate.finalizedHeader.beacon.slot = 42;
    lightClientFinalityUpdate.attestedHeader.beacon.slot = lightClientFinalityUpdate.finalizedHeader.beacon.slot + 1;

    const chain = mockChain();
    vi.spyOn(chain.lightClientServer, "getLatestForwardedFinality").mockReturnValue(null);
    vi.spyOn(chain.lightClientServer, "getFinalityUpdate").mockReturnValue(null);

    // make update not too early
    vi.spyOn(chain.clock, "msFromSlot").mockReturnValue(config.getSyncMessageDueMs(ForkName.altair) + 1000);

    expect(() => {
      validateLightClientFinalityUpdate(config, chain, lightClientFinalityUpdate);
    }).toThrow(LightClientErrorCode.FINALITY_UPDATE_NOT_MATCHING_LOCAL);
  });

  it("should not throw for valid update matching local and newer than forwarded", async () => {
    const lightClientFinalityUpdate: altair.LightClientFinalityUpdate =
      ssz.altair.LightClientFinalityUpdate.defaultValue();
    const chain = mockChain();

    lightClientFinalityUpdate.finalizedHeader.beacon.slot = 2;
    lightClientFinalityUpdate.signatureSlot = lightClientFinalityUpdate.finalizedHeader.beacon.slot + 1;

    vi.spyOn(chain.lightClientServer, "getLatestForwardedFinality").mockReturnValue({
      slot: 1,
      hasSupermajority: false,
    });
    vi.spyOn(chain.clock, "msFromSlot").mockReturnValue(config.getSyncMessageDueMs(ForkName.altair) + 1000);
    vi.spyOn(chain.lightClientServer, "getFinalityUpdate").mockReturnValue(lightClientFinalityUpdate);
    const markSpy = vi.spyOn(chain.lightClientServer, "markFinalityUpdateForwarded");

    expect(() => {
      validateLightClientFinalityUpdate(config, chain, lightClientFinalityUpdate);
    }).not.toThrow();
    expect(markSpy).toHaveBeenCalledWith(lightClientFinalityUpdate);
  });

  it("should accept same-slot supermajority upgrade over previously forwarded non-supermajority", async () => {
    const lightClientFinalityUpdate: altair.LightClientFinalityUpdate =
      ssz.altair.LightClientFinalityUpdate.defaultValue();
    lightClientFinalityUpdate.finalizedHeader.beacon.slot = 2;
    lightClientFinalityUpdate.signatureSlot = 3;
    // > 2/3 participation
    const trueCount = Math.floor(SYNC_COMMITTEE_SIZE * 2 / 3) + 1;
    lightClientFinalityUpdate.syncAggregate.syncCommitteeBits = BitArray.fromBoolArray(
      Array.from({length: SYNC_COMMITTEE_SIZE}, (_, i) => i < trueCount)
    );

    const chain = mockChain();
    vi.spyOn(chain.lightClientServer, "getLatestForwardedFinality").mockReturnValue({
      slot: 2,
      hasSupermajority: false,
    });
    vi.spyOn(chain.clock, "msFromSlot").mockReturnValue(config.getSyncMessageDueMs(ForkName.altair) + 1000);
    vi.spyOn(chain.lightClientServer, "getFinalityUpdate").mockReturnValue(lightClientFinalityUpdate);

    expect(() => {
      validateLightClientFinalityUpdate(config, chain, lightClientFinalityUpdate);
    }).not.toThrow();
  });
});
