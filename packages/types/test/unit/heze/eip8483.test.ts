import {describe, expect, it} from "vitest";
import {
  MAX_BUILDER_PQ_REGISTRATION_REQUESTS_PER_PAYLOAD,
  MAX_VALIDATOR_PQ_REGISTRATION_REQUESTS_PER_PAYLOAD,
} from "@lodestar/params";
import {ssz} from "../../../src/index.js";

describe("Heze EIP-8483 SSZ types", () => {
  it("encodes and decodes PQ registration containers with snake_case JSON keys", () => {
    const validatorRequest = {
      sourceAddress: new Uint8Array(20).fill(0x11),
      validatorPubkey: new Uint8Array(48).fill(0x22),
      pqData: new Uint8Array(80).fill(0x33),
      targetPubkey: new Uint8Array(48).fill(0x23),
      sweepThreshold: 32,
    };
    const validatorRequestJson = ssz.heze.ValidatorPQRegistrationRequest.toJson(validatorRequest) as Record<
      string,
      unknown
    >;
    expect(Object.keys(validatorRequestJson).sort()).toEqual([
      "pq_data",
      "source_address",
      "sweep_threshold",
      "target_pubkey",
      "validator_pubkey",
    ]);
    expect(ssz.heze.ValidatorPQRegistrationRequest.fromJson(validatorRequestJson)).toEqual(validatorRequest);

    const validatorRegistration = {
      validatorIndex: 7,
      pqData: new Uint8Array(80).fill(0x44),
      targetIndex: 8,
      sweepThreshold: 64,
      slot: 9,
    };
    const validatorRegistrationJson = ssz.heze.ValidatorPQRegistration.toJson(validatorRegistration) as Record<
      string,
      unknown
    >;
    expect(Object.keys(validatorRegistrationJson).sort()).toEqual([
      "pq_data",
      "slot",
      "sweep_threshold",
      "target_index",
      "validator_index",
    ]);
    expect(ssz.heze.ValidatorPQRegistration.fromJson(validatorRegistrationJson)).toEqual(validatorRegistration);

    const builderRequest = {
      sourceAddress: new Uint8Array(20).fill(0x55),
      builderPubkey: new Uint8Array(48).fill(0x66),
      pqData: new Uint8Array(40).fill(0x77),
    };
    const builderRequestJson = ssz.heze.BuilderPQRegistrationRequest.toJson(builderRequest) as Record<string, unknown>;
    expect(Object.keys(builderRequestJson).sort()).toEqual(["builder_pubkey", "pq_data", "source_address"]);
    expect(ssz.heze.BuilderPQRegistrationRequest.fromJson(builderRequestJson)).toEqual(builderRequest);

    const builderRegistration = {
      builderPubkey: new Uint8Array(48).fill(0x88),
      pqData: new Uint8Array(40).fill(0x99),
      slot: 10,
    };
    const builderRegistrationJson = ssz.heze.BuilderPQRegistration.toJson(builderRegistration) as Record<
      string,
      unknown
    >;
    expect(Object.keys(builderRegistrationJson).sort()).toEqual(["builder_pubkey", "pq_data", "slot"]);
    expect(ssz.heze.BuilderPQRegistration.fromJson(builderRegistrationJson)).toEqual(builderRegistration);
  });

  it("carries PQ registration requests in ExecutionRequests and ExecutionPayloadEnvelope", () => {
    const envelope = ssz.heze.ExecutionPayloadEnvelope.defaultValue();
    envelope.executionRequests.validatorPqRegistrations.push({
      sourceAddress: new Uint8Array(20).fill(0xaa),
      validatorPubkey: new Uint8Array(48).fill(0xbb),
      pqData: new Uint8Array(80).fill(0xcc),
      targetPubkey: new Uint8Array(48).fill(0xbb),
      sweepThreshold: 32,
    });
    envelope.executionRequests.builderPqRegistrations.push({
      sourceAddress: new Uint8Array(20).fill(0xdd),
      builderPubkey: new Uint8Array(48).fill(0xee),
      pqData: new Uint8Array(40).fill(0xff),
    });

    const json = ssz.heze.ExecutionPayloadEnvelope.toJson(envelope) as Record<string, unknown>;
    const requests = json.execution_requests as Record<string, unknown>;
    expect(Object.keys(requests).sort()).toEqual([
      "builder_deposits",
      "builder_exits",
      "builder_pq_registrations",
      "consolidations",
      "deposits",
      "validator_pq_registrations",
      "withdrawals",
    ]);

    const back = ssz.heze.ExecutionPayloadEnvelope.fromJson(json);
    expect(ssz.heze.ExecutionPayloadEnvelope.hashTreeRoot(back)).toEqual(
      ssz.heze.ExecutionPayloadEnvelope.hashTreeRoot(envelope)
    );
  });

  it("enforces PQ registration request list limits", () => {
    const overValidatorLimit = Array.from({length: MAX_VALIDATOR_PQ_REGISTRATION_REQUESTS_PER_PAYLOAD + 1}, () =>
      ssz.heze.ValidatorPQRegistrationRequest.defaultValue()
    );
    expect(() =>
      ssz.heze.ValidatorPQRegistrationRequests.deserialize(
        ssz.heze.ValidatorPQRegistrationRequests.serialize(overValidatorLimit)
      )
    ).toThrow(
      `Invalid list length ${MAX_VALIDATOR_PQ_REGISTRATION_REQUESTS_PER_PAYLOAD + 1} over limit ${MAX_VALIDATOR_PQ_REGISTRATION_REQUESTS_PER_PAYLOAD}`
    );

    const overBuilderLimit = Array.from({length: MAX_BUILDER_PQ_REGISTRATION_REQUESTS_PER_PAYLOAD + 1}, () =>
      ssz.heze.BuilderPQRegistrationRequest.defaultValue()
    );
    expect(() =>
      ssz.heze.BuilderPQRegistrationRequests.deserialize(
        ssz.heze.BuilderPQRegistrationRequests.serialize(overBuilderLimit)
      )
    ).toThrow(
      `Invalid list length ${MAX_BUILDER_PQ_REGISTRATION_REQUESTS_PER_PAYLOAD + 1} over limit ${MAX_BUILDER_PQ_REGISTRATION_REQUESTS_PER_PAYLOAD}`
    );
  });
});
