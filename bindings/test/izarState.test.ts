import {ssz} from "@lodestar/types";
import {describe, expect, it} from "vitest";
import bindings from "../src/index.js";
import {gloasConfig} from "./gloasFixture.js";

describe("Izar native state view", () => {
  it("refuses an Izar state", () => {
    const value = ssz.izar.BeaconState.defaultValue();
    value.fork.currentVersion = gloasConfig.IZAR_FORK_VERSION;
    value.fork.previousVersion = gloasConfig.HEZE_FORK_VERSION;
    const config = new bindings.BeaconConfig(
      {...gloasConfig, HEZE_FORK_EPOCH: 0, IZAR_FORK_EPOCH: 0},
      value.genesisValidatorsRoot
    );
    expect(() => bindings.BeaconStateView.createFromBytes(ssz.izar.BeaconState.serialize(value), config)).toThrow(
      "UnsupportedFork"
    );
  });
});
