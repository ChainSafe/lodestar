import {describe, expect, it} from "vitest";
import {createChainForkConfig} from "@lodestar/config";
import {chainConfig} from "@lodestar/config/default";
import {ForkName} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {getDefinitions as getPoolDefinitions} from "../../../src/beacon/routes/beacon/pool.js";
import {getDefinitions as getStateDefinitions} from "../../../src/beacon/routes/beacon/state.js";
import {getDefinitions as getValidatorDefinitions} from "../../../src/beacon/routes/validator.js";
import {MetaHeader} from "../../../src/utils/metadata.js";

describe("api / izar messages", () => {
  const config = createChainForkConfig({
    ...chainConfig,
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 0,
    ELECTRA_FORK_EPOCH: 0,
    FULU_FORK_EPOCH: 0,
    GLOAS_FORK_EPOCH: 0,
    HEZE_FORK_EPOCH: 0,
    IZAR_FORK_EPOCH: 0,
  });
  const pool = getPoolDefinitions(config);
  const state = getStateDefinitions(config);
  const validator = getValidatorDefinitions(config);
  // Fastify lower cases header names
  const izarHeaders = {[MetaHeader.Version]: ForkName.izar, "eth-consensus-version": ForkName.izar};

  it("submitPoolAttestationsV2 carries XMSS signatures", () => {
    const args = {signedAttestations: [ssz.izar.SingleAttestation.defaultValue()]};
    const {req} = pool.submitPoolAttestationsV2;
    const sszReq = req.writeReqSsz(args);
    expect(sszReq.headers?.[MetaHeader.Version]).toBe(ForkName.izar);
    expect(req.parseReqSsz({body: sszReq.body, headers: izarHeaders})).toEqual(args);
    expect(req.parseReqJson({body: req.writeReqJson(args).body, headers: izarHeaders})).toEqual(args);
  });

  it("submitPayloadAttestationMessages carries XMSS signatures", () => {
    const args = {payloadAttestationMessages: [ssz.izar.PayloadAttestationMessage.defaultValue()]};
    const {req} = pool.submitPayloadAttestationMessages;
    const sszReq = req.writeReqSsz(args);
    expect(sszReq.headers?.[MetaHeader.Version]).toBe(ForkName.izar);
    expect(req.parseReqSsz({body: sszReq.body, headers: izarHeaders})).toEqual(args);
    expect(req.parseReqJson({body: req.writeReqJson(args).body, headers: izarHeaders})).toEqual(args);
  });

  it("submitProposerPreferences carries XMSS signatures", () => {
    const args = {signedProposerPreferences: [ssz.izar.SignedProposerPreferences.defaultValue()]};
    const {req} = validator.submitProposerPreferences;
    const sszReq = req.writeReqSsz(args);
    expect(sszReq.headers?.[MetaHeader.Version]).toBe(ForkName.izar);
    expect(req.parseReqSsz({body: sszReq.body, headers: izarHeaders})).toEqual(args);
    expect(req.parseReqJson({body: req.writeReqJson(args).body, headers: izarHeaders})).toEqual(args);
  });

  it.each([ForkName.gloas, ForkName.izar] as const)("getStatePtc carries the %s PTC", (fork) => {
    const {PayloadTimelinessCommittee} = ssz[fork];
    const validators = Array.from({length: PayloadTimelinessCommittee.length}, (_, i) => i);
    const ptc = {slot: 9, validators};
    const meta = {executionOptimistic: false, finalized: false};
    const {data} = state.getStatePtc.resp;

    const json = data.toJson(ptc, meta);
    expect(json).toEqual({slot: "9", validators: validators.map(String)});
    expect(data.fromJson(json, meta)).toEqual(ptc);

    // Container{slot: Slot, validators: Vector[ValidatorIndex, PTC_SIZE]}, a vector adds no offset
    const bytes = data.serialize(ptc, meta);
    expect(bytes).toEqual(
      new Uint8Array([...ssz.Slot.serialize(ptc.slot), ...PayloadTimelinessCommittee.serialize(validators)])
    );
    expect(data.deserialize(bytes, meta)).toEqual(ptc);
  });
});
