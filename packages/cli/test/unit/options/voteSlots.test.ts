import {describe, expect, it} from "vitest";
import {parseVoteSlotsArg} from "../../../src/options/beaconNodeOptions/chain.js";

describe("parseVoteSlotsArg", () => {
  it("parses a valid list for a selected family", () => {
    expect(parseVoteSlotsArg("6,10,18,26", "telemetry-attestation-slots", true, 32)).toEqual([6, 10, 18, 26]);
  });

  it("is absent when the flag is absent", () => {
    expect(parseVoteSlotsArg(undefined, "telemetry-attestation-slots", false, 32)).toBeUndefined();
  });

  it("rejects the flag without its event family", () => {
    expect(() => parseVoteSlotsArg("4", "telemetry-attestation-slots", false, 32)).toThrow(
      "needs its event family in --telemetry-events"
    );
  });

  it("rejects a repeated flag", () => {
    expect(() => parseVoteSlotsArg(["4", "8"] as unknown as string, "telemetry-attestation-slots", true, 32)).toThrow(
      "may be given once"
    );
  });

  it("rejects an invalid list with the flag named", () => {
    expect(() => parseVoteSlotsArg("4,4", "telemetry-attestation-slots", true, 32)).toThrow(
      "Invalid --telemetry-attestation-slots"
    );
  });
});
