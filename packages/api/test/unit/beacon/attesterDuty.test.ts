import {describe, expect, it} from "vitest";
import {AttesterDutyType} from "../../../src/beacon/routes/validator.js";

describe("attester duty", () => {
  const duty = {
    pubkey: `0x${"11".repeat(48)}`,
    validator_index: "7",
    committee_index: "2",
    committee_length: "128",
    committees_at_slot: "4",
    validator_committee_index: "5",
    slot: "64",
  };

  it("reads a duty from a beacon node that names no aggregator", () => {
    expect(AttesterDutyType.fromJson(duty)).toMatchObject({
      validatorIndex: 7,
      slot: 64,
      isAggregator: false,
      aggregatorPosition: 0,
    });
  });

  it("keeps the aggregator a beacon node names", () => {
    const withAggregator = {...duty, is_aggregator: true, aggregator_position: "3"};
    expect(AttesterDutyType.fromJson(withAggregator)).toMatchObject({isAggregator: true, aggregatorPosition: 3});
    expect(AttesterDutyType.toJson(AttesterDutyType.fromJson(withAggregator))).toEqual(withAggregator);
  });
});
