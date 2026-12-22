import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {ForkName} from "@lodestar/params";
import {altair, ssz} from "@lodestar/types";
import {RequiredSelective} from "@lodestar/utils";
import {LightClientErrorCode} from "../../../../src/chain/errors/lightClientError.js";
import {IBeaconChain} from "../../../../src/chain/index.js";
import {validateLightClientFinalityUpdate} from "../../../../src/chain/validation/lightClientFinalityUpdate.js";
import {getMockedBeaconChain} from "../../../mocks/mockedBeaconChain.js";

describe("Light Client Finality Update validation", () => {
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

  afterEach(() => {
    vi.clearAllTimers();
  });

  function mockChain(): RequiredSelective<IBeaconChain, "lightClientServer"> {
    const chain = getMockedBeaconChain();
    // newer than all previously forwarded finality updates
    vi.spyOn(chain.lightClientServer, "isFinalityUpdateNewerThanForwarded").mockReturnValue(true);
    // not received too early
    vi.spyOn(chain.clock, "msFromSlot").mockReturnValue(config.getSyncMessageDueMs(ForkName.altair) + 1000);
    return chain;
  }

  function finalityUpdate(finalizedSlot: number): altair.LightClientFinalityUpdate {
    const update = ssz.altair.LightClientFinalityUpdate.defaultValue();
    update.finalizedHeader.beacon.slot = finalizedSlot;
    update.attestedHeader.beacon.slot = finalizedSlot + 1;
    update.signatureSlot = finalizedSlot + 2;
    return update;
  }

  it("should return invalid - finality update already forwarded", () => {
    const gossipedUpdate = finalityUpdate(2);
    const chain = mockChain();
    vi.spyOn(chain.lightClientServer, "isFinalityUpdateNewerThanForwarded").mockReturnValue(false);
    vi.spyOn(chain.lightClientServer, "getFinalityUpdate").mockReturnValue(gossipedUpdate);

    expect(() => validateLightClientFinalityUpdate(config, chain, gossipedUpdate)).toThrow(
      LightClientErrorCode.FINALITY_UPDATE_ALREADY_FORWARDED
    );
    expect(chain.lightClientServer.onFinalityUpdateForwarded).not.toHaveBeenCalled();
  });

  it("should return invalid - finality update received too early", () => {
    const gossipedUpdate = finalityUpdate(2);
    const chain = mockChain();
    vi.spyOn(chain.lightClientServer, "getFinalityUpdate").mockReturnValue(gossipedUpdate);
    vi.spyOn(chain.clock, "msFromSlot").mockReturnValue(0);

    expect(() => validateLightClientFinalityUpdate(config, chain, gossipedUpdate)).toThrow(
      LightClientErrorCode.FINALITY_UPDATE_RECEIVED_TOO_EARLY
    );
  });

  it("should return invalid - finality update not matching local", () => {
    const gossipedUpdate = finalityUpdate(42);
    const chain = mockChain();
    vi.spyOn(chain.lightClientServer, "getFinalityUpdate").mockReturnValue(finalityUpdate(41));

    expect(() => validateLightClientFinalityUpdate(config, chain, gossipedUpdate)).toThrow(
      LightClientErrorCode.FINALITY_UPDATE_NOT_MATCHING_LOCAL
    );
    expect(chain.lightClientServer.onFinalityUpdateForwarded).not.toHaveBeenCalled();
  });

  it("should return invalid - not matching local when no local finality update yet", () => {
    const gossipedUpdate = finalityUpdate(42);
    const chain = mockChain();
    vi.spyOn(chain.lightClientServer, "getFinalityUpdate").mockReturnValue(null);

    expect(() => validateLightClientFinalityUpdate(config, chain, gossipedUpdate)).toThrow(
      LightClientErrorCode.FINALITY_UPDATE_NOT_MATCHING_LOCAL
    );
  });

  it("should accept an update equal to the local one and record it as forwarded", () => {
    const gossipedUpdate = finalityUpdate(64);
    const chain = mockChain();
    // A separate but equal instance, as the gossiped update is deserialized from the network
    vi.spyOn(chain.lightClientServer, "getFinalityUpdate").mockReturnValue(
      ssz.altair.LightClientFinalityUpdate.clone(gossipedUpdate)
    );

    expect(() => validateLightClientFinalityUpdate(config, chain, gossipedUpdate)).not.toThrow();
    expect(chain.lightClientServer.isFinalityUpdateNewerThanForwarded).toHaveBeenCalledWith(gossipedUpdate);
    expect(chain.lightClientServer.onFinalityUpdateForwarded).toHaveBeenCalledWith(gossipedUpdate);
  });
});
