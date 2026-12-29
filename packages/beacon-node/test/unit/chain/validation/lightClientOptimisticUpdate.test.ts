import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {ForkName} from "@lodestar/params";
import {altair, ssz} from "@lodestar/types";
import {RequiredSelective} from "@lodestar/utils";
import {LightClientErrorCode} from "../../../../src/chain/errors/lightClientError.js";
import {IBeaconChain} from "../../../../src/chain/index.js";
import {validateLightClientOptimisticUpdate} from "../../../../src/chain/validation/lightClientOptimisticUpdate.js";
import {getMockedBeaconChain} from "../../../mocks/mockedBeaconChain.js";

describe("Light Client Optimistic Update validation", () => {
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
    const chain = getMockedBeaconChain({config});
    // newer than all previously forwarded optimistic updates
    vi.spyOn(chain.lightClientServer, "isOptimisticUpdateNewerThanForwarded").mockReturnValue(true);
    // not received too early
    vi.spyOn(chain.clock, "msFromSlot").mockReturnValue(config.getSyncMessageDueMs(ForkName.altair) + 1000);
    return chain;
  }

  function optimisticUpdate(attestedSlot: number): altair.LightClientOptimisticUpdate {
    const update = ssz.altair.LightClientOptimisticUpdate.defaultValue();
    update.attestedHeader.beacon.slot = attestedSlot;
    update.signatureSlot = attestedSlot + 1;
    return update;
  }

  it("should return invalid - optimistic update already forwarded", () => {
    const gossipedUpdate = optimisticUpdate(2);
    const chain = mockChain();
    vi.spyOn(chain.lightClientServer, "isOptimisticUpdateNewerThanForwarded").mockReturnValue(false);
    vi.spyOn(chain.lightClientServer, "getOptimisticUpdate").mockReturnValue(gossipedUpdate);

    expect(() => validateLightClientOptimisticUpdate(config, chain, gossipedUpdate)).toThrow(
      LightClientErrorCode.OPTIMISTIC_UPDATE_ALREADY_FORWARDED
    );
    expect(chain.lightClientServer.onOptimisticUpdateForwarded).not.toHaveBeenCalled();
  });

  it("should return invalid - optimistic update received too early", () => {
    const gossipedUpdate = optimisticUpdate(2);
    const chain = mockChain();
    vi.spyOn(chain.lightClientServer, "getOptimisticUpdate").mockReturnValue(gossipedUpdate);
    vi.spyOn(chain.clock, "msFromSlot").mockReturnValue(0);

    expect(() => validateLightClientOptimisticUpdate(config, chain, gossipedUpdate)).toThrow(
      LightClientErrorCode.OPTIMISTIC_UPDATE_RECEIVED_TOO_EARLY
    );
  });

  it("should return invalid - optimistic update not matching local", () => {
    const gossipedUpdate = optimisticUpdate(42);
    const chain = mockChain();
    vi.spyOn(chain.lightClientServer, "getOptimisticUpdate").mockReturnValue(optimisticUpdate(1));

    expect(() => validateLightClientOptimisticUpdate(config, chain, gossipedUpdate)).toThrow(
      LightClientErrorCode.OPTIMISTIC_UPDATE_NOT_MATCHING_LOCAL
    );
    expect(chain.lightClientServer.onOptimisticUpdateForwarded).not.toHaveBeenCalled();
  });

  it("should return invalid - not matching local when no local optimistic update yet", () => {
    const gossipedUpdate = optimisticUpdate(42);
    const chain = mockChain();
    vi.spyOn(chain.lightClientServer, "getOptimisticUpdate").mockReturnValue(null);

    expect(() => validateLightClientOptimisticUpdate(config, chain, gossipedUpdate)).toThrow(
      LightClientErrorCode.OPTIMISTIC_UPDATE_NOT_MATCHING_LOCAL
    );
  });

  it("should accept an update equal to the local one and record it as forwarded", () => {
    const gossipedUpdate = optimisticUpdate(64);
    const chain = mockChain();
    // A separate but equal instance, as the gossiped update is deserialized from the network
    vi.spyOn(chain.lightClientServer, "getOptimisticUpdate").mockReturnValue(
      ssz.altair.LightClientOptimisticUpdate.clone(gossipedUpdate)
    );

    expect(() => validateLightClientOptimisticUpdate(config, chain, gossipedUpdate)).not.toThrow();
    expect(chain.lightClientServer.isOptimisticUpdateNewerThanForwarded).toHaveBeenCalledWith(gossipedUpdate);
    expect(chain.lightClientServer.onOptimisticUpdateForwarded).toHaveBeenCalledWith(gossipedUpdate);
  });
});
