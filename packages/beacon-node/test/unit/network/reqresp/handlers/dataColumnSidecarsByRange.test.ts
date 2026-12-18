import {describe, expect, it} from "vitest";
import {createChainForkConfig} from "@lodestar/config";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {validateDataColumnSidecarsByRangeRequest} from "../../../../../src/network/reqresp/handlers/dataColumnSidecarsByRange.js";

describe("validateDataColumnSidecarsByRangeRequest", () => {
  const config = createChainForkConfig({
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 0,
    ELECTRA_FORK_EPOCH: 0,
    FULU_FORK_EPOCH: 0,
  });
  const currentEpoch = 1;
  const startSlot = SLOTS_PER_EPOCH;

  it("sorts the requested columns and drops repeats", () => {
    const request = {startSlot, count: 1, columns: [5, 3, 5, 0]};
    expect(validateDataColumnSidecarsByRangeRequest(config, currentEpoch, request).columns).toEqual([0, 3, 5]);
  });

  it("keeps columns that are already ascending", () => {
    const request = {startSlot, count: 1, columns: [1, 2, 127]};
    expect(validateDataColumnSidecarsByRangeRequest(config, currentEpoch, request).columns).toEqual([1, 2, 127]);
  });
});
